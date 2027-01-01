import { resolveShortId, shortIdCandidate } from '../../src/host/short-id.ts';
import { sessionTargetFailureText } from '../../src/features/session/session-id.ts';

export type TestSessionTarget =
  | { ok: true; target: { sessionId: string; title?: string } }
  | { ok: false; error: string };

/**
 * 单测里替身 manager 的会话寻址：用宿主真实短 id 规则与失败分类，
 * 用例只验证命令拿到结果后怎么回执。
 */
export function resolveTestSessionTarget(
  entries: readonly { id: string; title?: string }[],
  raw: string,
  options: { acceptUnlisted?: 'live' | 'any'; hasLive?: (id: string) => boolean } = {},
): TestSessionTarget {
  const resolved = resolveShortId('session', entries.map((entry) => entry.id), raw);
  if (resolved.ok) {
    const entry = entries.find((item) => item.id === resolved.id)!;
    return {
      ok: true,
      target: { sessionId: entry.id, ...(entry.title === undefined ? {} : { title: entry.title }) },
    };
  }
  const candidate = shortIdCandidate('session', raw);
  if (candidate !== undefined && options.acceptUnlisted !== undefined
    && (options.acceptUnlisted === 'any' || options.hasLive?.(candidate) === true)) {
    return { ok: true, target: { sessionId: candidate } };
  }
  return {
    ok: false,
    error: sessionTargetFailureText({
      ok: false,
      reason: resolved.reason,
      input: resolved.input,
      ...(resolved.reason === 'ambiguous' ? { count: resolved.count } : {}),
    }),
  };
}
