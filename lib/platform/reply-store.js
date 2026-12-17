const EVENT_PREFIX = 'INTERACTION_CREATE:';
/** 平台窗口 60 分钟，取 30 分钟留余量；命令回执有效期同用。 */
export const REPLY_WINDOW_MS = 30 * 60 * 1000;
const DEFAULT_TTL_MS = REPLY_WINDOW_MS;
/** 平台上限就是 4 次。 */
const DEFAULT_LIMIT = 4;
const DEFAULT_KEEP_PER_TARGET = 3;
const DEFAULT_MAX_TARGETS = 200;
export class ReplyStore {
    persistence;
    logger;
    ttlMs;
    limit;
    keep;
    maxTargets;
    now;
    targets = new Map();
    loaded = new Set();
    constructor(options) {
        this.persistence = options.persistence;
        this.logger = options.logger;
        this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
        this.limit = options.limit ?? DEFAULT_LIMIT;
        this.keep = options.keepPerTarget ?? DEFAULT_KEEP_PER_TARGET;
        this.maxTargets = options.maxTargets ?? DEFAULT_MAX_TARGETS;
        this.now = options.now ?? Date.now;
    }
    recordMessage(scope, targetId, msgId, receivedAt) {
        if (!targetId || !msgId)
            return;
        const target = { scope, targetId };
        this.ensure(target);
        const at = Math.min(receivedAt ?? this.now(), this.now());
        if (!this.push(target, { kind: 'msg', id: msgId, at, used: 0 }))
            return;
        this.persistence.rememberMessage(target, msgId, at);
    }
    recordEvent(scope, targetId, eventId) {
        if (!targetId || !eventId)
            return;
        const target = { scope, targetId };
        this.ensure(target);
        this.push(target, { kind: 'event', id: `${EVENT_PREFIX}${eventId}`, at: this.now(), used: 0 });
    }
    resolve(target, allowEvent) {
        this.ensure(target);
        const candidate = this.pick(target, allowEvent);
        if (candidate === undefined)
            return { scope: target.scope, targetId: target.targetId };
        const used = this.markUsed(target, candidate);
        return candidate.kind === 'event'
            ? { scope: target.scope, targetId: target.targetId, eventId: candidate.id, msgSeq: used }
            : { scope: target.scope, targetId: target.targetId, msgId: candidate.id };
    }
    forget(target) {
        const key = this.key(target);
        const existed = this.targets.delete(key);
        this.loaded.delete(key);
        this.persistence.forgetTarget(target);
        if (existed) {
            this.logger.warn?.(`qqterm: 被动回复凭证已失效，改用主动推送（${target.scope}:${target.targetId}）`);
        }
    }
    flush() {
        this.persistence.flush();
    }
    dispose() {
        this.flush();
        this.targets.clear();
        this.loaded.clear();
    }
    key(target) {
        return `${target.scope}:${target.targetId}`;
    }
    /** 首次碰到某目标才从持久层取回窗口内的消息凭证，事件凭证只存在内存。 */
    ensure(target) {
        const key = this.key(target);
        if (this.loaded.has(key))
            return;
        this.loaded.add(key);
        const cutoff = this.now() - this.ttlMs;
        const list = this.persistence
            .liveMessages(target, cutoff)
            .map((entry) => ({ kind: 'msg', id: entry.id, at: entry.at, used: entry.used }));
        list.sort((a, b) => a.at - b.at);
        this.targets.set(key, list.slice(-this.keep));
    }
    /** 同一 id 只登记一次：平台窗口按原消息时间算，重推/补发不能续命。 */
    push(target, entry) {
        const key = this.key(target);
        const list = this.targets.get(key) ?? [];
        if (list.some((item) => item.id === entry.id))
            return false;
        list.push(entry);
        list.sort((a, b) => a.at - b.at);
        if (list.length > this.keep)
            list.splice(0, list.length - this.keep);
        this.targets.delete(key);
        this.targets.set(key, list);
        this.loaded.add(key);
        if (this.targets.size > this.maxTargets) {
            const oldest = this.targets.keys().next().value;
            if (oldest !== undefined) {
                this.targets.delete(oldest);
                this.loaded.delete(oldest);
            }
        }
        return true;
    }
    live(target) {
        const key = this.key(target);
        const list = this.targets.get(key);
        if (list === undefined)
            return [];
        const cutoff = this.now() - this.ttlMs;
        const kept = list.filter((entry) => entry.at >= cutoff);
        if (kept.length === 0)
            this.targets.delete(key);
        else if (kept.length !== list.length)
            this.targets.set(key, kept);
        return kept;
    }
    pick(target, allowEvent) {
        const list = this.live(target);
        for (let index = list.length - 1; index >= 0; index -= 1) {
            const candidate = list[index];
            if (candidate.kind === 'event' && !allowEvent)
                continue;
            if (this.canUse(candidate))
                return candidate;
        }
        return undefined;
    }
    canUse(entry) {
        return this.now() - entry.at <= this.ttlMs && entry.used < this.limit;
    }
    markUsed(target, entry) {
        entry.used += 1;
        if (entry.kind === 'msg') {
            const persisted = this.persistence.incrementUsed(target, entry.id);
            if (persisted > entry.used)
                entry.used = persisted;
        }
        return entry.used;
    }
}
//# sourceMappingURL=reply-store.js.map