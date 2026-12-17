/** 被动回复凭证唯一事实源：候选选择与 msg_seq 在内存，msg_id 与用量落盘交给持久层。 */
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';
import type { ReplyPersistence } from './reply-persistence.ts';

export interface ResolvedReplyTarget extends ReplyTarget {
  msgId?: string;
  eventId?: string;
  /** 平台按 (event_id, msg_seq) 去重，同一次互动回多条必须换 seq。 */
  msgSeq?: number;
}

type ReplyIdKind = 'msg' | 'event';

interface ReplyEntry {
  kind: ReplyIdKind;
  id: string;
  at: number;
  used: number;
}

export interface ReplyStoreOptions {
  persistence: ReplyPersistence;
  logger: Logger;
  ttlMs?: number;
  limit?: number;
  keepPerTarget?: number;
  maxTargets?: number;
  now?: () => number;
}

const EVENT_PREFIX = 'INTERACTION_CREATE:';
/** 平台窗口 60 分钟，取 30 分钟留余量；命令回执有效期同用。 */
export const REPLY_WINDOW_MS = 30 * 60 * 1000;
const DEFAULT_TTL_MS = REPLY_WINDOW_MS;
/** 平台上限就是 4 次。 */
const DEFAULT_LIMIT = 4;
const DEFAULT_KEEP_PER_TARGET = 3;
const DEFAULT_MAX_TARGETS = 200;

export class ReplyStore {
  private readonly persistence: ReplyPersistence;
  private readonly logger: Logger;
  private readonly ttlMs: number;
  private readonly limit: number;
  private readonly keep: number;
  private readonly maxTargets: number;
  private readonly now: () => number;
  private readonly targets = new Map<string, ReplyEntry[]>();
  private readonly loaded = new Set<string>();

  public constructor(options: ReplyStoreOptions) {
    this.persistence = options.persistence;
    this.logger = options.logger;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.limit = options.limit ?? DEFAULT_LIMIT;
    this.keep = options.keepPerTarget ?? DEFAULT_KEEP_PER_TARGET;
    this.maxTargets = options.maxTargets ?? DEFAULT_MAX_TARGETS;
    this.now = options.now ?? Date.now;
  }

  public recordMessage(
    scope: ChatScope,
    targetId: string | undefined,
    msgId: string | undefined,
    receivedAt?: number,
  ): void {
    if (!targetId || !msgId) return;
    const target: ReplyTarget = { scope, targetId };
    this.ensure(target);
    const at = Math.min(receivedAt ?? this.now(), this.now());
    if (!this.push(target, { kind: 'msg', id: msgId, at, used: 0 })) return;
    this.persistence.rememberMessage(target, msgId, at);
  }

  public recordEvent(scope: ChatScope, targetId: string | undefined, eventId: string | undefined): void {
    if (!targetId || !eventId) return;
    const target: ReplyTarget = { scope, targetId };
    this.ensure(target);
    this.push(target, { kind: 'event', id: `${EVENT_PREFIX}${eventId}`, at: this.now(), used: 0 });
  }

  public resolve(target: ReplyTarget, allowEvent: boolean): ResolvedReplyTarget {
    this.ensure(target);
    const candidate = this.pick(target, allowEvent);
    if (candidate === undefined) return { scope: target.scope, targetId: target.targetId };
    const used = this.markUsed(target, candidate);
    return candidate.kind === 'event'
      ? { scope: target.scope, targetId: target.targetId, eventId: candidate.id, msgSeq: used }
      : { scope: target.scope, targetId: target.targetId, msgId: candidate.id };
  }

  public forget(target: ReplyTarget): void {
    const key = this.key(target);
    const existed = this.targets.delete(key);
    this.loaded.delete(key);
    this.persistence.forgetTarget(target);
    if (existed) {
      this.logger.warn?.(`qqterm: 被动回复凭证已失效，改用主动推送（${target.scope}:${target.targetId}）`);
    }
  }

  public flush(): void {
    this.persistence.flush();
  }

  public dispose(): void {
    this.flush();
    this.targets.clear();
    this.loaded.clear();
  }

  private key(target: ReplyTarget): string {
    return `${target.scope}:${target.targetId}`;
  }

  /** 首次碰到某目标才从持久层取回窗口内的消息凭证，事件凭证只存在内存。 */
  private ensure(target: ReplyTarget): void {
    const key = this.key(target);
    if (this.loaded.has(key)) return;
    this.loaded.add(key);
    const cutoff = this.now() - this.ttlMs;
    const list: ReplyEntry[] = this.persistence
      .liveMessages(target, cutoff)
      .map((entry) => ({ kind: 'msg' as const, id: entry.id, at: entry.at, used: entry.used }));
    list.sort((a, b) => a.at - b.at);
    this.targets.set(key, list.slice(-this.keep));
  }

  /** 同一 id 只登记一次：平台窗口按原消息时间算，重推/补发不能续命。 */
  private push(target: ReplyTarget, entry: ReplyEntry): boolean {
    const key = this.key(target);
    const list = this.targets.get(key) ?? [];
    if (list.some((item) => item.id === entry.id)) return false;
    list.push(entry);
    list.sort((a, b) => a.at - b.at);
    if (list.length > this.keep) list.splice(0, list.length - this.keep);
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

  private live(target: ReplyTarget): ReplyEntry[] {
    const key = this.key(target);
    const list = this.targets.get(key);
    if (list === undefined) return [];
    const cutoff = this.now() - this.ttlMs;
    const kept = list.filter((entry) => entry.at >= cutoff);
    if (kept.length === 0) this.targets.delete(key);
    else if (kept.length !== list.length) this.targets.set(key, kept);
    return kept;
  }

  private pick(target: ReplyTarget, allowEvent: boolean): ReplyEntry | undefined {
    const list = this.live(target);
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const candidate = list[index]!;
      if (candidate.kind === 'event' && !allowEvent) continue;
      if (this.canUse(candidate)) return candidate;
    }
    return undefined;
  }

  private canUse(entry: ReplyEntry): boolean {
    return this.now() - entry.at <= this.ttlMs && entry.used < this.limit;
  }

  private markUsed(target: ReplyTarget, entry: ReplyEntry): number {
    entry.used += 1;
    if (entry.kind === 'msg') {
      const persisted = this.persistence.incrementUsed(target, entry.id);
      if (persisted > entry.used) entry.used = persisted;
    }
    return entry.used;
  }
}