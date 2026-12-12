import { errorMessage } from "../shared/utils.js";
import { classifyDeliveryError } from "./channel.js";
/** 失败分类与码表在通道层；再导出一次，供队列的使用方（含测试）拿同一份 */
export { classifyDeliveryError } from "./channel.js";
/** 没有会话归属的消息（命令回复、公告、入站兜底）共用的队列键 */
export const UNSCOPED_KEY = '';
/** 每条队列最多留多少条：溢出时先清过期的，再丢最旧的一条 */
const MAX_PENDING = 200;
function errorText(err) {
    return errorMessage(err);
}
function isExpired(item, now) {
    return item.expiresAt !== undefined && now >= item.expiresAt;
}
/**
 * 出站投递队列。
 *
 * 队列在内存里（重启即丢），键是会话 id（没有会话用 UNSCOPED_KEY）：同一会话的
 * 消息保持原顺序，不同会话互不阻塞。它是「这条消息还没送到」，不是「会话状态」，
 * 所以不落盘。
 */
export class Outbox {
    queues = new Map();
    /** 每会话 FIFO：已经排上队的发送按它串行，flush 也在同一条链上 */
    chains = new Map();
    logger;
    classify;
    onChannelBroken;
    /** 冲刷中（ready 与入站消息可能同时触发） */
    flushing = false;
    constructor(options) {
        this.logger = options.logger;
        this.classify = options.classify ?? classifyDeliveryError;
        this.onChannelBroken = options.onChannelBroken;
    }
    /** 该会话（或缺省时任意会话）还有消息在等 */
    hasPending(key) {
        return this.pendingCount(key) > 0;
    }
    /**
     * 发送一条：排在所属会话 FIFO 上；队里已有积压就直接排到队尾。
     * 成功返回 sent；暂不可用或队尾有积压返回 queued；过期返回 expired；
     * 内容类失败原样返回，由调用方决定切分还是发替代消息；鉴权失败触发渠道释放。
     */
    deliver(key, label, run, options = {}) {
        const expiresAt = options.ttlMs === undefined ? undefined : Date.now() + options.ttlMs;
        const item = {
            label,
            run,
            ...(expiresAt === undefined ? {} : { expiresAt }),
            ...(options.onDiscard === undefined ? {} : { onDiscard: options.onDiscard }),
        };
        return this.onChain(key, () => this.attempt(key, item));
    }
    /**
     * 冲刷队列：按会话、按原顺序补发。
     *
     * 遇到仍然暂不可用就停在这条上（网络没回来，继续发只会更糟）；内容类失败或
     * 过期单条丢弃、不挡后面的消息，并让这条消息的 onDiscard 说一句事实。鉴权失败
     * 直接清队并释放渠道。
     */
    async flush() {
        if (this.flushing || this.queues.size === 0)
            return;
        this.flushing = true;
        try {
            for (const key of [...this.queues.keys()]) {
                await this.onChain(key, () => this.drain(key));
                if (this.queues.size === 0)
                    return;
            }
        }
        finally {
            this.flushing = false;
        }
    }
    /** 渠道没了：队列里的消息再也不会送达，直接丢掉 */
    clear() {
        if (this.queues.size > 0)
            this.logger.warn(`qqterm: dropping ${this.pendingCount()} queued message(s)`);
        this.queues.clear();
    }
    /** 等待中的条数（日志与测试用）；给 key 就只数这个会话 */
    pendingCount(key) {
        if (key !== undefined)
            return this.queues.get(key)?.length ?? 0;
        let total = 0;
        for (const queue of this.queues.values())
            total += queue.length;
        return total;
    }
    /** 把一段工作排到 key 的 FIFO 末尾；前一段失败不挡后一段 */
    onChain(key, task) {
        const previous = this.chains.get(key) ?? Promise.resolve();
        const result = previous.then(() => task());
        const settled = result.then(() => { }, () => { });
        this.chains.set(key, settled);
        void settled.then(() => {
            if (this.chains.get(key) === settled)
                this.chains.delete(key);
        });
        return result;
    }
    /** 在当前 FIFO 位置上真正尝试一次投递 */
    async attempt(key, item) {
        // 入队前就过期：不占队列，也不试发
        if (isExpired(item, Date.now())) {
            this.logDiscard(item, 'expired');
            await item.onDiscard?.('expired');
            return 'expired';
        }
        if (this.hasPending(key)) {
            await this.enqueue(key, item);
            return 'queued';
        }
        try {
            await item.run();
            return 'sent';
        }
        catch (err) {
            const failure = this.classify(err);
            if (failure === 'unavailable')
                return this.breakChannel(err);
            if (failure !== 'transient') {
                this.logger.warn(`qqterm: ${item.label} not delivered (${failure}): ${errorText(err)}`);
                return failure;
            }
            this.logger.error(`qqterm: ${item.label} failed, queued until the channel recovers: ${errorText(err)}`);
            await this.enqueue(key, item);
            return 'queued';
        }
    }
    /** 排队：先清过期项，再按上限丢最旧的，最后追加到队尾 */
    async enqueue(key, item) {
        let queue = this.queues.get(key);
        if (queue === undefined) {
            queue = [];
            this.queues.set(key, queue);
        }
        await this.purgeExpired(queue);
        if (queue.length >= MAX_PENDING) {
            const dropped = queue.shift();
            if (dropped !== undefined) {
                this.logDiscard(dropped, 'overflow');
                await dropped.onDiscard?.('overflow');
            }
        }
        queue.push(item);
    }
    /** 清掉已经过期的条目；只从队列里删，不删空的 key（后面还要 push） */
    async purgeExpired(queue) {
        const now = Date.now();
        for (let i = queue.length - 1; i >= 0; i -= 1) {
            const item = queue[i];
            if (!isExpired(item, now))
                continue;
            queue.splice(i, 1);
            this.logDiscard(item, 'expired');
            await item.onDiscard?.('expired');
        }
    }
    /** 在 FIFO 上清空一个会话的积压 */
    async drain(key) {
        const queue = this.queues.get(key);
        if (queue === undefined)
            return;
        while (queue.length > 0) {
            const item = queue[0];
            if (isExpired(item, Date.now())) {
                queue.shift();
                this.logDiscard(item, 'expired');
                await item.onDiscard?.('expired');
                continue;
            }
            try {
                await item.run();
                queue.shift();
            }
            catch (err) {
                const failure = this.classify(err);
                if (failure === 'unavailable') {
                    this.breakChannel(err);
                    return;
                }
                if (failure === 'oversize' || failure === 'blocked') {
                    queue.shift();
                    this.logger.error(`qqterm: ${item.label} dropped after recovery (${failure}): ${errorText(err)}`);
                    await item.onDiscard?.(failure);
                    continue;
                }
                this.logger.warn(`qqterm: ${item.label} still failing (${queue.length} message(s) waiting): ${errorText(err)}`);
                break;
            }
        }
        if (queue.length === 0)
            this.queues.delete(key);
    }
    logDiscard(item, reason) {
        this.logger.warn(`qqterm: ${item.label} discarded (${reason})`);
    }
    breakChannel(err) {
        const reason = errorText(err);
        this.logger.error(`qqterm: QQ channel is no longer usable (${reason})`);
        this.queues.clear();
        this.onChannelBroken?.(reason);
        return 'unavailable';
    }
}
//# sourceMappingURL=outbox.js.map