/** 只负责持有与清理，不理解各项的终态语义（resolve / reject / handoff 仍由通道处理）。 */
import type { AskHandle } from './ports.ts';

export interface PendingEntryBase {
  handle?: AskHandle;
  signal?: AbortSignal;
  onAbort?: () => void;
  /** 当前卡片仍在署名时，回放等它真正交给投递层 */
  ready?: Promise<void>;
}

export function attachAbort(
  entry: PendingEntryBase,
  signal: AbortSignal | undefined,
  onAbort: () => void,
): void {
  if (signal === undefined) return;
  entry.signal = signal;
  entry.onAbort = onAbort;
  signal.addEventListener('abort', onAbort, { once: true });
}

export function detachAbort(entry: PendingEntryBase): void {
  if (entry.onAbort !== undefined && entry.signal !== undefined) {
    entry.signal.removeEventListener('abort', entry.onAbort);
  }
}

export class PendingRegistry<K, V extends PendingEntryBase> {
  private readonly items = new Map<K, V>();

  get(key: K): V | undefined { return this.items.get(key); }
  has(key: K): boolean { return this.items.has(key); }
  set(key: K, value: V): void { this.items.set(key, value); }
  delete(key: K): boolean { return this.items.delete(key); }
  values(): IterableIterator<V> { return this.items.values(); }
  keys(): IterableIterator<K> { return this.items.keys(); }

  /** 取走全部项（不清理句柄与监听），由调用方按各自终态处理 */
  takeAll(): V[] {
    const all = [...this.items.values()];
    this.items.clear();
    return all;
  }

  /** 删除并清理：先移除取消监听，再放弃当前 Ask 句柄 */
  remove(key: K): V | undefined {
    const entry = this.items.get(key);
    if (entry === undefined) return undefined;
    this.items.delete(key);
    detachAbort(entry);
    entry.handle?.abandon();
    return entry;
  }

  clear(): void {
    for (const entry of this.items.values()) {
      detachAbort(entry);
      entry.handle?.abandon();
    }
    this.items.clear();
  }

  async replay(key: K): Promise<boolean> {
    const entry = this.items.get(key);
    if (entry === undefined) return false;
    await entry.ready;
    if (this.items.get(key) !== entry || entry.handle === undefined) return false;
    entry.handle.replay();
    return true;
  }
}
