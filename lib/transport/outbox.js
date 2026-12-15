import { errorMessage } from "../features/shared/utils.js";
import { classifyDeliveryError } from "./platform-port.js";
export { classifyDeliveryError } from "./platform-port.js";
const MAX_PENDING = 200;
function errorText(err) {
    return errorMessage(err);
}
function isExpired(item, now) {
    return item.expiresAt !== undefined && now >= item.expiresAt;
}
export class Outbox {
    queue = [];
    chain = Promise.resolve();
    logger;
    classify;
    onChannelBroken;
    flushing = false;
    constructor(options) {
        this.logger = options.logger;
        this.classify = options.classify ?? classifyDeliveryError;
        this.onChannelBroken = options.onChannelBroken;
    }
    deliver(label, run, options = {}) {
        const expiresAt = options.ttlMs === undefined ? undefined : Date.now() + options.ttlMs;
        const item = {
            label,
            run,
            ...(expiresAt === undefined ? {} : { expiresAt }),
            ...(options.onDiscard === undefined ? {} : { onDiscard: options.onDiscard }),
        };
        return this.onChain(() => this.attempt(item));
    }
    async flush() {
        if (this.flushing || this.queue.length === 0)
            return;
        this.flushing = true;
        try {
            await this.onChain(() => this.drain());
        }
        finally {
            this.flushing = false;
        }
    }
    clear() {
        if (this.queue.length > 0)
            this.logger.warn(`qqterm: dropping ${this.pendingCount()} queued message(s)`);
        this.queue = [];
    }
    pendingCount() {
        return this.queue.length;
    }
    onChain(task) {
        const previous = this.chain;
        const result = previous.then(() => task());
        this.chain = result.then(() => { }, () => { });
        return result;
    }
    async attempt(item) {
        if (isExpired(item, Date.now())) {
            this.logDiscard(item, 'expired');
            await item.onDiscard?.('expired');
            return 'expired';
        }
        if (this.queue.length > 0) {
            await this.enqueue(item);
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
            await this.enqueue(item);
            return 'queued';
        }
    }
    async enqueue(item) {
        await this.purgeExpired();
        if (this.queue.length >= MAX_PENDING) {
            const dropped = this.queue.shift();
            if (dropped !== undefined) {
                this.logDiscard(dropped, 'overflow');
                await dropped.onDiscard?.('overflow');
            }
        }
        this.queue.push(item);
    }
    async purgeExpired() {
        const now = Date.now();
        for (let i = this.queue.length - 1; i >= 0; i -= 1) {
            const item = this.queue[i];
            if (!isExpired(item, now))
                continue;
            this.queue.splice(i, 1);
            this.logDiscard(item, 'expired');
            await item.onDiscard?.('expired');
        }
    }
    async drain() {
        while (this.queue.length > 0) {
            const item = this.queue[0];
            if (isExpired(item, Date.now())) {
                this.queue.shift();
                this.logDiscard(item, 'expired');
                await item.onDiscard?.('expired');
                continue;
            }
            try {
                await item.run();
                this.queue.shift();
            }
            catch (err) {
                const failure = this.classify(err);
                if (failure === 'unavailable') {
                    this.breakChannel(err);
                    return;
                }
                if (failure === 'oversize' || failure === 'blocked') {
                    this.queue.shift();
                    this.logger.error(`qqterm: ${item.label} dropped after recovery (${failure}): ${errorText(err)}`);
                    await item.onDiscard?.(failure);
                    continue;
                }
                this.logger.warn(`qqterm: ${item.label} still failing (${this.queue.length} message(s) waiting): ${errorText(err)}`);
                break;
            }
        }
    }
    logDiscard(item, reason) {
        this.logger.warn(`qqterm: ${item.label} discarded (${reason})`);
    }
    breakChannel(err) {
        const reason = errorText(err);
        this.logger.error(`qqterm: QQ channel is no longer usable (${reason})`);
        this.queue = [];
        this.onChannelBroken?.(reason);
        return 'unavailable';
    }
}
//# sourceMappingURL=outbox.js.map