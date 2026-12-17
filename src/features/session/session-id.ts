/**
 * 会话 id 铸造。统一带 `session-` 前缀对齐宿主约定（#81）：
 * 社区插件按该前缀识别正常会话，裸 UUID 会被误判为子代理会话。
 */
import { randomUUID } from 'node:crypto';
import { cleanInline, clip } from '../format/inline.ts';

/** 铸造新会话 id（随机全局唯一，避免多进程并发撞出重复 id） */
export function mintSessionId(): string {
  return `session-${randomUUID()}`;
}

/** 会话 id 的展示短形式：去掉统一的 `session-` 前缀，取前 8 位。 */
export function shortSessionId(id: string): string {
  return id.replace(/^session-/, '').slice(0, 8);
}
const PRINT_MAX = 28;

export type SessionIdMatch<T> =
  | { ok: true; entry: T }
  | { ok: false; error: string };

function safeArg(raw: string): string {
  const cleaned = cleanInline(raw);
  return cleaned === '' ? '—' : clip(cleaned, PRINT_MAX);
}

/** 会话目标匹配：完整 id、`session-` 前缀、8 位短 id 与 `#` 前缀都认 */
export function matchSessionTarget<T extends { id: string }>(
  entries: readonly T[],
  raw: string,
): SessionIdMatch<T> {
  const arg = raw.trim().replace(/^#/, '');
  const printable = safeArg(raw.trim());
  if (arg === '') return { ok: false, error: '缺少目标（会话短 id）' };

  if (arg.length < 4) {
    return {
      ok: false,
      error: /^\d+$/.test(arg)
        ? `不能按序号选，用列表里的 8 位短 id（收到 ${printable}）`
        : 'id 至少 4 位，列表里的 8 位短 id 直接可用',
    };
  }

  const matches = entries.filter((entry) => entry.id === arg
    || entry.id.startsWith(arg)
    || shortSessionId(entry.id).startsWith(arg));
  if (matches.length === 0) return { ok: false, error: `没有匹配的会话: ${printable}` };
  if (matches.length > 1) return { ok: false, error: `id 前缀匹配到 ${matches.length} 个会话，多写几位再试` };
  return { ok: true, entry: matches[0]! };
}

/** 输入去掉 `#` 后是否像会话 id 前缀 */
export function targetIdCandidate(raw: string): string | undefined {
  const arg = raw.trim().replace(/^#/, '');
  return arg.length >= 4 ? arg : undefined;
}
