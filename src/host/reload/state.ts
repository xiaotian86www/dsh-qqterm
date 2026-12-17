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
import type { ReloadNotice, ReloadPhase, ReloadState } from '../../features/commands/plugin-admin.ts';
export type { ReloadNotice, ReloadPhase, ReloadState };

export { errorText };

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
