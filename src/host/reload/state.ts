/**
 * 热重载状态文件
 *
 * 重载会 dispose 当前 fiber：命令处理器写下的「通知谁、什么时候开始」在内存里
 * 活不过一次 dispose，结果也只能靠落盘传给新 fiber。因此状态文件是这条链路
 * 唯一的事实来源，只存那一轮重载最必要的事实。
 *
 * 路径按 profile 隔离（`~/.dsh-qqterm/reload/<sha1(profileDir)>.json`）：web 与
 * 开发 profile 经常同时开着，共用一份文件会互相覆盖 notify 与结果。
 */
import { errorText } from '../../errors.ts';
import { formatRelativeTime } from '../../features/format/time.ts';
import type { ReloadNotice } from '../../features/commands/plugin-admin.ts';
export type { ReloadNotice };

export { errorText };

export type ReloadPhase = 'done' | 'failed';

export interface ReloadState {
  /** 这一轮的结论；undefined 表示还没跑完（只有 startedAt 与 notify） */
  phase?: ReloadPhase;
  /** 这一轮重载的发起时间（毫秒） */
  startedAt: number;
  notify?: ReloadNotice;
  /** 这一轮实际被替换的 entry（空数组 = 没有任何变化）；undefined = 判不出来 */
  replaced?: string[];
  /** `reconcileProfile` 返回值里的重启原因：非空表示部分改动要重启才生效 */
  restartReason?: string;
  /** 失败原因（已截断） */
  error?: string;
}

/** 校验状态：形状不对当作没有记录，不让排障信息挡住重载主流程 */
export function parseReloadState(parsed: unknown): ReloadState | undefined {
  if (parsed === null || typeof parsed !== 'object') return undefined;
  const raw = parsed as Partial<ReloadState>;
  if (raw.phase !== undefined && raw.phase !== 'done' && raw.phase !== 'failed') {
    return undefined;
  }
  return {
    ...raw,
    phase: raw.phase,
    startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
  };
}

/** 状态的一句话描述（`/status` 用）；无记录时返回 undefined */
export function describeReloadState(state: ReloadState | undefined): string | undefined {
  if (state === undefined) return undefined;
  const when = formatRelativeTime(state.startedAt);
  if (state.phase === undefined) return `🔄 进行中 · ${when}`;
  if (state.phase === 'failed') return `❌ 失败 · ${when}`;
  return state.restartReason === undefined
    ? `✅ 已应用 · ${when}`
    : `⚠️ 已应用，部分改动需重启 · ${when}`;
}
