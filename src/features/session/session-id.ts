/**
 * 会话 id 统一带 `session-` 前缀：宿主与社区插件按该前缀区分正常会话，
 * 裸 UUID 会被误判为子代理会话。
 */
import { randomUUID } from 'node:crypto';
import { cleanInline, clip } from '../format/inline.ts';

export function mintSessionId(): string {
  return `session-${randomUUID()}`;
}

export function shortSessionId(id: string): string {
  return id.replace(/^session-/, '').slice(0, 8);
}

/** 展示与命令里的会话句柄：固定前缀加 8 位短 id。 */
export function displaySessionId(id: string): string {
  return `s:${shortSessionId(id)}`;
}
const PRINT_MAX = 28;

export type SessionIdMatch<T> =
  | { ok: true; entry: T }
  | { ok: false; error: string };

function safeArg(raw: string): string {
  const cleaned = cleanInline(raw);
  return cleaned === '' ? '—' : clip(cleaned, PRINT_MAX);
}

export function matchSessionTarget<T extends { id: string }>(
  entries: readonly T[],
  raw: string,
): SessionIdMatch<T> {
  const arg = raw.trim().replace(/^s:/, '');
  const printable = safeArg(raw.trim());
  if (arg === '') return { ok: false, error: '缺少目标（会话短 id）' };

  if (arg.length < 4) {
    return {
      ok: false,
      error: /^\d+$/.test(arg)
        ? `不能按序号选，用 s: 开头的 8 位短 id（收到 ${printable}）`
        : 'id 至少 4 位，列表里的 s: 短 id 直接可用',
    };
  }

  const matches = entries.filter((entry) => entry.id === arg
    || entry.id.startsWith(arg)
    || shortSessionId(entry.id).startsWith(arg));
  if (matches.length === 0) return { ok: false, error: `没有匹配的会话: ${printable}` };
  if (matches.length > 1) return { ok: false, error: `id 前缀匹配到 ${matches.length} 个会话，多写几位再试` };
  return { ok: true, entry: matches[0]! };
}

export function targetIdCandidate(raw: string): string | undefined {
  const arg = raw.trim().replace(/^s:/, '');
  return arg.length >= 4 ? arg : undefined;
}
