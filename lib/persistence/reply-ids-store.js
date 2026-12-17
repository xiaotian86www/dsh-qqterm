/** 被动回复凭证文件：~/.dsh-qqterm/reply-ids.json，按 appId 隔离，多 profile 共用时用量取最大。 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PLUGIN_HOME } from "../features/shared/dirs.js";
import { errorMessage } from "../features/shared/utils.js";
import { writeJsonAtomic } from "./atomic-json.js";
const PERSIST_INTERVAL_MS = 1000;
export class ReplyIdsStore {
    appId;
    logger;
    file;
    ttlMs;
    now;
    targets = new Map();
    flushTimer = null;
    lastPersistedAt = 0;
    constructor(options) {
        this.appId = options.appId;
        this.logger = options.logger;
        this.file = options.file ?? resolve(PLUGIN_HOME, 'reply-ids.json');
        this.ttlMs = options.ttlMs;
        this.now = options.now ?? Date.now;
        this.load();
    }
    rememberMessage(target, id, at) {
        const key = this.key(target);
        const list = this.targets.get(key) ?? [];
        if (list.some((entry) => entry.id === id))
            return;
        list.push({ id, at, used: 0 });
        list.sort((a, b) => a.at - b.at);
        this.targets.set(key, list);
        this.schedulePersist();
    }
    liveMessages(target, since) {
        const list = this.targets.get(this.key(target)) ?? [];
        return list
            .filter((entry) => entry.at >= since)
            .map((entry) => ({ id: entry.id, at: entry.at, used: entry.used }));
    }
    incrementUsed(target, id) {
        const entry = this.targets.get(this.key(target))?.find((item) => item.id === id);
        if (entry === undefined)
            return 0;
        entry.used += 1;
        this.schedulePersist();
        return entry.used;
    }
    forgetTarget(target) {
        if (!this.targets.delete(this.key(target)))
            return;
        this.schedulePersist();
    }
    flush() {
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        this.persist();
        this.lastPersistedAt = this.now();
    }
    key(target) {
        return `${this.appId}:${target.scope}:${target.targetId}`;
    }
    schedulePersist() {
        if (this.flushTimer !== null)
            return;
        const wait = Math.max(0, this.lastPersistedAt + PERSIST_INTERVAL_MS - this.now());
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            this.flush();
        }, wait);
        this.flushTimer.unref?.();
    }
    load() {
        let text;
        try {
            text = readFileSync(this.file, 'utf8');
        }
        catch {
            return;
        }
        try {
            const parsed = JSON.parse(text);
            const targets = parsed?.targets;
            if (targets === null || typeof targets !== 'object')
                return;
            for (const [key, bucket] of Object.entries(targets)) {
                const ids = Array.isArray(bucket?.ids) ? bucket.ids : [];
                const list = [];
                for (const raw of ids) {
                    if (typeof raw?.id !== 'string' || typeof raw.at !== 'number')
                        continue;
                    list.push({ id: raw.id, at: raw.at, used: typeof raw.used === 'number' && raw.used > 0 ? raw.used : 0 });
                }
                list.sort((a, b) => a.at - b.at);
                if (list.length > 0)
                    this.targets.set(key, list);
            }
        }
        catch (err) {
            this.logger.warn(`被动回复缓存解析失败（按空处理）: ${errorMessage(err)}`);
        }
    }
    persist() {
        try {
            const merged = this.mergeFromDisk();
            const cutoff = this.now() - this.ttlMs;
            const targets = {};
            for (const [key, list] of merged) {
                const ids = [];
                for (const entry of list) {
                    if (entry.at < cutoff)
                        continue;
                    ids.push({ id: entry.id, at: entry.at, ...(entry.used > 0 ? { used: entry.used } : {}) });
                }
                if (ids.length > 0)
                    targets[key] = { ids };
            }
            writeJsonAtomic(this.file, { version: 1, targets });
        }
        catch (err) {
            this.logger.warn(`被动回复缓存写入失败: ${errorMessage(err)}`);
        }
    }
    mergeFromDisk() {
        const merged = new Map();
        for (const [key, list] of this.targets)
            merged.set(key, list.map((entry) => ({ ...entry })));
        let text;
        try {
            text = readFileSync(this.file, 'utf8');
        }
        catch {
            return merged;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            return merged;
        }
        const cutoff = this.now() - this.ttlMs;
        const targets = parsed?.targets;
        if (targets === null || typeof targets !== 'object')
            return merged;
        for (const [key, bucket] of Object.entries(targets)) {
            const ids = Array.isArray(bucket?.ids) ? bucket.ids : [];
            const list = merged.get(key) ?? [];
            for (const raw of ids) {
                if (typeof raw?.id !== 'string' || typeof raw.at !== 'number' || raw.at < cutoff)
                    continue;
                const existing = list.find((entry) => entry.id === raw.id);
                const used = typeof raw.used === 'number' ? raw.used : 0;
                if (existing) {
                    existing.used = Math.max(existing.used, used);
                    continue;
                }
                list.push({ id: raw.id, at: raw.at, used });
            }
            if (list.length > 0) {
                list.sort((a, b) => a.at - b.at);
                merged.set(key, list);
            }
        }
        return merged;
    }
}
//# sourceMappingURL=reply-ids-store.js.map