import { errorMessage } from "../shared/utils.js";
import { classifyDeliveryError } from "./platform-port.js";
export { classifyDeliveryError } from "./platform-port.js";
export const UNSCOPED_KEY = '';
const MAX_PENDING = 200;
function errorText(err) {
    return errorMessage(err);
}
function isExpired(item, now) {
    return item.expiresAt !== undefined && now >= item.expiresAt;
}
export class Outbox {
    queues = new Map();
    chains = new Map();
    logger;
    classify;
    onChannelBroken;
    flushing = false;
    constructor(options) {
        this.logger = options.logger;
        this.classify = options.classify ?? classifyDeliveryError;
        this.onChannelBroken = options.onChannelBroken;
    }
    hasPending(key) {
        return this.pendingCount(key) > 0;
    }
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
    clear() {
        if (this.queues.size > 0)
            this.logger.warn(`qqterm: dropping ${this.pendingCount()} queued message(s)`);
        this.queues.clear();
    }
    pendingCount(key) {
        if (key !== undefined)
            return this.queues.get(key)?.length ?? 0;
        let total = 0;
        for (const queue of this.queues.values())
            total += queue.length;
        return total;
    }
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
    async attempt(key, item) {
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