export function attachAbort(entry, signal, onAbort) {
    if (signal === undefined)
        return;
    entry.signal = signal;
    entry.onAbort = onAbort;
    signal.addEventListener('abort', onAbort, { once: true });
}
export function detachAbort(entry) {
    if (entry.onAbort !== undefined && entry.signal !== undefined) {
        entry.signal.removeEventListener('abort', entry.onAbort);
    }
}
export class PendingRegistry {
    items = new Map();
    get(key) { return this.items.get(key); }
    has(key) { return this.items.has(key); }
    set(key, value) { this.items.set(key, value); }
    delete(key) { return this.items.delete(key); }
    values() { return this.items.values(); }
    keys() { return this.items.keys(); }
    /** 取走全部项（不清理句柄与监听），由调用方按各自终态处理 */
    takeAll() {
        const all = [...this.items.values()];
        this.items.clear();
        return all;
    }
    /** 删除并清理：先移除取消监听，再放弃当前 Ask 句柄 */
    remove(key) {
        const entry = this.items.get(key);
        if (entry === undefined)
            return undefined;
        this.items.delete(key);
        detachAbort(entry);
        entry.handle?.abandon();
        return entry;
    }
    clear() {
        for (const entry of this.items.values()) {
            detachAbort(entry);
            entry.handle?.abandon();
        }
        this.items.clear();
    }
    async replay(key) {
        const entry = this.items.get(key);
        if (entry === undefined)
            return false;
        await entry.ready;
        if (this.items.get(key) !== entry || entry.handle === undefined)
            return false;
        entry.handle.replay();
        return true;
    }
}
//# sourceMappingURL=pending-registry.js.map