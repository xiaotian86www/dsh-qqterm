import { cleanInline, clip } from '../format/inline.ts';
import type { HostSessionTargetLookup } from '../host-port.ts';
const PRINT_MAX = 28;

function safeArg(raw: string): string {
  const cleaned = cleanInline(raw);
  return cleaned === '' ? '—' : clip(cleaned, PRINT_MAX);
}

/** 宿主解析失败后的用户文案；匹配规则不在功能层。 */
export function sessionTargetFailureText(
  failure: Extract<HostSessionTargetLookup, { ok: false }>,
): string {
  switch (failure.reason) {
    case 'empty':
      return '缺少目标（会话短 id）';
    case 'numeric':
      return `不能按序号选，用列表里的会话短 id（收到 ${safeArg(failure.input)}）`;
    case 'too-short':
      return '会话短 id 位数不足，列表里的短 id 可只写开头几位';
    case 'ambiguous':
      return `id 前缀匹配到 ${failure.count ?? 0} 个会话，多写几位再试`;
    case 'not-found':
      return `没有匹配的会话: ${safeArg(failure.input)}`;
  }
}
