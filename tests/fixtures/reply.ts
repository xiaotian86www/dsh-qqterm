import type { ReplyPersistence, StoredReplyId } from '../../src/platform/reply-persistence.ts';
import { ReplyStore } from '../../src/platform/reply-store.ts';
import type { Logger, ReplyTarget } from '../../src/types.ts';

/** 平台层测试用的内存持久层：只验证 ReplyStore 的语义，文件行为由 tests/persistence 覆盖。 */
export class MemoryReplyPersistence implements ReplyPersistence {
  private readonly map = new Map<string, StoredReplyId[]>();

  private key(target: ReplyTarget): string {
    return `${target.scope}:${target.targetId}`;
  }

  rememberMessage(target: ReplyTarget, id: string, at: number): void {
    const list = this.map.get(this.key(target)) ?? [];
    if (list.some((entry) => entry.id === id)) return;
    list.push({ id, at, used: 0 });
    list.sort((a, b) => a.at - b.at);
    this.map.set(this.key(target), list);
  }

  liveMessages(target: ReplyTarget, since: number): StoredReplyId[] {
    return (this.map.get(this.key(target)) ?? [])
      .filter((entry) => entry.at >= since)
      .map((entry) => ({ ...entry }));
  }

  incrementUsed(target: ReplyTarget, id: string): number {
    const entry = this.map.get(this.key(target))?.find((item) => item.id === id);
    if (entry === undefined) return 0;
    entry.used += 1;
    return entry.used;
  }

  forgetTarget(target: ReplyTarget): void {
    this.map.delete(this.key(target));
  }

  flush(): void {}

  /** 断言哪些东西进入了持久层（例如事件凭证不应出现）。 */
  snapshot(): Record<string, StoredReplyId[]> {
    const out: Record<string, StoredReplyId[]> = {};
    for (const [key, list] of this.map) out[key] = list.map((entry) => ({ ...entry }));
    return out;
  }
}

export function makeReplyStore(
  logger: Logger,
  options: { limit?: number; now?: () => number; persistence?: MemoryReplyPersistence } = {},
): { store: ReplyStore; persistence: MemoryReplyPersistence } {
  const persistence = options.persistence ?? new MemoryReplyPersistence();
  const store = new ReplyStore({
    persistence,
    logger,
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { store, persistence };
}
