import { commandLink } from './format/inline.ts';

/** 只列重发可能变好的瞬时故障；鉴权、参数类错误重发也不会变好 */
export const RETRYABLE_FAILURE_CODES: ReadonlySet<string> = new Set([
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'EMPTY_RESPONSE',
  'MALFORMED_RESPONSE',
]);

/** retry 超过该值才提示：前三次重试静默，避免每次重试都刷屏 */
export const RETRY_NOTICE_AFTER = 3;

/** 原因行里上游原文的最大字符数（再长就截断，避免一条消息被堆栈撑爆） */
const MESSAGE_MAX = 1500;

export interface TurnFailureInfo {
  code: string;
  message: string;
}

/**
 * 失败原因行。保留上游原文（只压换行、超长截断）：排查 429 要看到
 * provider / 网关的原话，才能分清本地限流还是真过载。
 */
export function formatReason(code: string, message: string): string {
  const text = message.replace(/\s+/g, ' ').trim();
  if (text === '') return `原因: \`${code}\``;
  const clipped = text.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX)}…（已截断）` : text;
  return `原因: \`${code}\` · ${clipped}`;
}

function formatDelay(delayMs: number): string {
  return delayMs >= 1000 ? `${(delayMs / 1000).toFixed(1)}s` : `${Math.round(delayMs)}ms`;
}

/**
 * 重试进行中的提示（第 4 次起每条重试都发）：只报次数、等待与上游原因，
 * 不发按钮——还没有结论。
 */
export function formatRetryNotice(event: {
  retry: number;
  maxRetries?: number;
  delayMs?: number;
  failure?: { code: string; message: string };
}): string {
  const total = event.maxRetries === undefined ? '' : `/${event.maxRetries}`;
  const wait = event.delayMs === undefined || event.delayMs <= 0 ? '' : ` · ${formatDelay(event.delayMs)} 后发起`;
  const lines = [`⏳ 第 ${event.retry}${total} 次重试${wait}`];
  if (event.failure !== undefined) lines.push(formatReason(event.failure.code, event.failure.message));
  return lines.join('\n');
}

/**
 * 失败告知；canRetry 只在重发有意义时传 true：
 * 配置类失败（如 NO_ADAPTER、AUTH）重发也是同一个结果，只给原因，不给下一步。
 */
export function formatTurnFailure(failure: TurnFailureInfo, canRetry: boolean): string {
  const lines = ['❌ 本轮失败', formatReason(failure.code, failure.message)];
  if (canRetry) lines.push('', commandLink('/retry', '重跑上一条消息'));
  return lines.join('\n');
}
