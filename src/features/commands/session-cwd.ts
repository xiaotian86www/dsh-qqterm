/**
 * `/get`、`/ls`、`/run` 的会话工作目录：命令开头写 `#<会话>` 时，改用该会话此刻的
 * 运行目录（工作树里的会话是树路径，运行期 cd 也生效）；不写仍用宿主进程当前目录。
 */
import { statSync } from 'node:fs';
import type { Logger } from '../../types.ts';
import { errorMessage } from '../../errors.ts';
import type { SessionManager } from '../session/index.ts';
import { sessionTargetLabel } from '../session-source.ts';

/** 开头的 `#<会话>` 与它后面的原文；第一个词不像会话目标时返回 undefined */
export interface SessionPrefix {
  /** 带 `#` 的目标原文，交给 SessionManager 的同一套匹配 */
  readonly target: string;
  /** 目标之后的原文，未切词 */
  readonly rest: string;
}

/** 取开头的 `#<会话>`；目标单独一个词时 `rest` 为空串 */
export function takeSessionPrefix(raw: string): SessionPrefix | undefined {
  const match = /^\s*#(\S+)(?:\s+([\s\S]*))?$/.exec(raw);
  if (match === null) return undefined;
  return { target: `#${match[1] as string}`, rest: match[2] ?? '' };
}

export type SessionDirectoryResult =
  | { ok: true; directory: string; sessionId: string }
  | { ok: false; text: string };

/** 解析会话目标并取它此刻可用的工作目录；失败给出可直接发送的回执 */
export async function resolveSessionDirectory(
  manager: SessionManager,
  target: string,
  logger: Logger | undefined,
  command: 'get' | 'ls' | 'run',
): Promise<SessionDirectoryResult> {
  let resolved;
  try {
    resolved = await manager.resolveSessionTarget(target);
  } catch (err) {
    logger?.warn(`/${command} 解析会话目标失败: ${errorMessage(err)}`);
    return { ok: false, text: `❌ 读取会话失败: ${errorMessage(err)}` };
  }
  if (!resolved.ok) return { ok: false, text: `⚠️ ${resolved.error}` };

  const { sessionId, title } = resolved.target;
  const label = sessionTargetLabel(sessionId, title);
  let directory: string | undefined;
  try {
    directory = await manager.directoryForSession(sessionId);
  } catch (err) {
    logger?.warn(`/${command} 读取会话目录失败: ${errorMessage(err)}`);
  }
  if (directory === undefined || directory === '') {
    return { ok: false, text: `⚠️ 读不到这个会话的工作目录: ${label}` };
  }
  try {
    if (statSync(directory).isDirectory()) return { ok: true, directory, sessionId };
  } catch {
    // 目录不存在或读不到，都归为读不到工作目录
  }
  return { ok: false, text: `⚠️ 读不到这个会话的工作目录: ${label}` };
}
