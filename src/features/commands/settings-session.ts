/** 设置类命令的会话目标：沿用 `s:<会话>` 前缀，写在最前 */
import type { SessionManager } from '../session/index.ts';
import { takeSessionPrefix } from './session-cwd.ts';
import { openTargetSession } from './sessions.ts';

export interface SettingsInput {
  rest: string;
  target?: string;
  /** 生成可点击指令时放在参数前的会话前缀，含尾随空格 */
  prefix: string;
}

export function splitSettingsInput(raw: string): SettingsInput {
  const prefix = takeSessionPrefix(raw);
  if (prefix === undefined) return { rest: raw, prefix: '' };
  return { rest: prefix.rest, target: prefix.target, prefix: `${prefix.target} ` };
}

export async function openSettingsTarget(
  manager: SessionManager,
  target: string | undefined,
  verb: string,
): Promise<{ ok: true; sessionId?: string } | { ok: false; text: string }> {
  if (target === undefined) return { ok: true };
  const opened = await openTargetSession(manager, target, verb);
  if (!opened.ok) return { ok: false, text: opened.text };
  return { ok: true, sessionId: opened.record.sessionId };
}
