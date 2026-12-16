/** 被动回复凭证唯一事实源：msg_id 与用量落盘，event_id 只在内存。 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { writeJsonAtomic } from '../features/shared/json-file.ts';
import { PLUGIN_HOME } from '../features/shared/dirs.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';
import { errorMessage } from '../features/shared/utils.ts';

export interface ResolvedReplyTarget extends ReplyTarget {
  msgId?: string;
  eventId?: string;
  /** 平台按 (event_id, msg_seq) 去重，同一次互动回多条必须换 seq。 */
  msgSeq?: number;
}

export type ReplyIdKind = 'msg' | 'event';

interface ReplyEntry {
  kind: ReplyIdKind;
  id: string;
  at: number;
  used: number;
}

interface PersistedEntry {
  id: string;
  at: number;
  used?: number;
}

interface PersistedTarget {
  ids?: PersistedEntry[];
}

interface PersistedFile {
  version?: number;
  targets?: Record<string, PersistedTarget>;
}

export interface ReplyStoreOptions {
  appId: string;
  logger: Logger;
  file?: string;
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
const PERSIST_INTERVAL_MS = 1000;

export function defaultReplyStorePath(): string {
  return resolve(PLUGIN_HOME, 'reply-ids.json');
}

export class ReplyStore {
  private readonly appId: string;
  private readonly logger: Logger;
  private readonly file: string;
  private readonly ttlMs: number;
  private readonly limit: number;
  private readonly keep: number;
  private readonly maxTargets: number;
  private readonly now: () => number;
  private readonly targets = new Map<string, ReplyEntry[]>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPersistedAt = 0;

  public constructor(options: ReplyStoreOptions) {
    this.appId = options.appId;
    this.logger = options.logger;
    this.file = options.file ?? defaultReplyStorePath();
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.limit = options.limit ?? DEFAULT_LIMIT;
    this.keep = options.keepPerTarget ?? DEFAULT_KEEP_PER_TARGET;
    this.maxTargets = options.maxTargets ?? DEFAULT_MAX_TARGETS;
    this.now = options.now ?? Date.now;
    this.load();
  }

  public recordMessage(
    scope: ChatScope,
    targetId: string | undefined,
    msgId: string | undefined,
    receivedAt?: number,
  ): void {
    if (!targetId || !msgId) return;
    const now = this.now();
    this.push(scope, targetId, {
      kind: 'msg',
      id: msgId,
      at: Math.min(receivedAt ?? now, now),
      used: 0,
    });
    this.schedulePersist();
  }

  public recordEvent(scope: ChatScope, targetId: string | undefined, eventId: string | undefined): void {
    if (!targetId || !eventId) return;
    this.push(scope, targetId, {
      kind: 'event',
      id: `${EVENT_PREFIX}${eventId}`,
      at: this.now(),
      used: 0,
    });
  }


  public resolve(target: ReplyTarget, allowEvent: boolean): ResolvedReplyTarget {
    const candidate = this.pick(target, allowEvent);
    if (candidate === undefined) return { scope: target.scope, targetId: target.targetId };
    const used = this.markUsed(candidate);
    return candidate.kind === 'event'
      ? {
        scope: target.scope,
        targetId: target.targetId,
        eventId: candidate.id,
        msgSeq: used,
      }
      : { scope: target.scope, targetId: target.targetId, msgId: candidate.id };
  }


  public forget(target: ReplyTarget): void {
    if (!this.targets.delete(this.key(target.scope, target.targetId))) return;
    this.logger.warn?.(`qqterm: 被动回复凭证已失效，改用主动推送（${target.scope}:${target.targetId}）`);
    this.schedulePersist();
  }

  public flush(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.persist();
    this.lastPersistedAt = this.now();
  }

  public dispose(): void {
    this.flush();
    this.targets.clear();
  }


  private key(scope: ChatScope, targetId: string): string {
    return `${this.appId}:${scope}:${targetId}`;
  }

  /** 同一 id 只登记一次：平台窗口按原消息时间算，重推/补发不能续命。 */
  private push(scope: ChatScope, targetId: string, entry: ReplyEntry): void {
    const key = this.key(scope, targetId);
    const list = this.targets.get(key) ?? [];
    if (list.some((item) => item.id === entry.id)) return;
    list.push(entry);
    list.sort((a, b) => a.at - b.at);
    if (list.length > this.keep) list.splice(0, list.length - this.keep);
    this.targets.delete(key);
    this.targets.set(key, list);
    if (this.targets.size > this.maxTargets) {
      const oldest = this.targets.keys().next().value;
      if (oldest !== undefined) this.targets.delete(oldest);
    }
  }

  private live(scope: ChatScope, targetId: string): ReplyEntry[] {
    const key = this.key(scope, targetId);
    const list = this.targets.get(key);
    if (list === undefined) return [];
    const cutoff = this.now() - this.ttlMs;
    const kept = list.filter((entry) => entry.at >= cutoff);
    if (kept.length === 0) this.targets.delete(key);
    else if (kept.length !== list.length) this.targets.set(key, kept);
    return kept;
  }

  private pick(target: ReplyTarget, allowEvent: boolean): ReplyEntry | undefined {
    const list = this.live(target.scope, target.targetId);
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

  private markUsed(entry: ReplyEntry): number {
    entry.used += 1;
    if (entry.kind === 'msg') this.schedulePersist();
    return entry.used;
  }


  private schedulePersist(): void {
    if (this.flushTimer !== null) return;
    const wait = Math.max(0, this.lastPersistedAt + PERSIST_INTERVAL_MS - this.now());
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, wait);
    this.flushTimer.unref?.();
  }

  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(text) as PersistedFile;
      const targets = parsed?.targets;
      if (targets === null || typeof targets !== 'object') return;
      const cutoff = this.now() - this.ttlMs;
      for (const [key, bucket] of Object.entries(targets)) {
        const ids = Array.isArray(bucket?.ids) ? bucket.ids : [];
        const list: ReplyEntry[] = [];
        for (const raw of ids) {
          if (typeof raw?.id !== 'string' || typeof raw.at !== 'number') continue;
          if (raw.at < cutoff) continue;
          list.push({
            kind: 'msg',
            id: raw.id,
            at: raw.at,
            used: typeof raw.used === 'number' && raw.used > 0 ? raw.used : 0,
          });
        }
        list.sort((a, b) => a.at - b.at);
        if (list.length > 0) this.targets.set(key, list.slice(-this.keep));
      }
    } catch (err) {
      this.logger.warn(`被动回复缓存解析失败（按空处理）: ${errorMessage(err)}`);
    }
  }

  private persist(): void {
    try {
      const merged = this.mergeFromDisk();
      const cutoff = this.now() - this.ttlMs;
      const targets: Record<string, PersistedTarget> = {};
      for (const [key, list] of merged) {
        const ids: PersistedEntry[] = [];
        for (const entry of list) {
          if (entry.kind !== 'msg' || entry.at < cutoff) continue;
          ids.push({
            id: entry.id,
            at: entry.at,
            ...(entry.used > 0 ? { used: entry.used } : {}),
          });
        }
        if (ids.length > 0) targets[key] = { ids };
      }
      writeJsonAtomic(this.file, { version: 1, targets } satisfies PersistedFile);
    } catch (err) {
      this.logger.warn(`被动回复缓存写入失败: ${errorMessage(err)}`);
    }
  }

  /** 写盘前与磁盘合并：同一 appId 可能被多个 profile 共用，按 id 取最大用量。 */
  private mergeFromDisk(): Map<string, ReplyEntry[]> {
    const merged = new Map<string, ReplyEntry[]>();
    for (const [key, list] of this.targets) merged.set(key, [...list]);

    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return merged;
    }
    let parsed: PersistedFile;
    try {
      parsed = JSON.parse(text) as PersistedFile;
    } catch {
      return merged;
    }
    const cutoff = this.now() - this.ttlMs;
    const targets = parsed?.targets;
    if (targets === null || typeof targets !== 'object') return merged;

    for (const [key, bucket] of Object.entries(targets)) {
      const ids = Array.isArray(bucket?.ids) ? bucket.ids : [];
      const list = merged.get(key) ?? [];
      for (const raw of ids) {
        if (typeof raw?.id !== 'string' || typeof raw.at !== 'number' || raw.at < cutoff) continue;
        const existing = list.find((entry) => entry.id === raw.id);
        const used = typeof raw.used === 'number' ? raw.used : 0;
        if (existing) {
          existing.used = Math.max(existing.used, used);
          continue;
        }
        if (list.length >= this.keep) continue;
        list.push({ kind: 'msg', id: raw.id, at: raw.at, used });
      }
      if (list.length > 0) {
        list.sort((a, b) => a.at - b.at);
        merged.set(key, list);
      }
    }
    return merged;
  }
}
