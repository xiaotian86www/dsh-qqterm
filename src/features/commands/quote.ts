/**
 * 带引用命令的引用取材
 *
 * quoteRef 与附件下载都在消息进入功能层之前完成（见 platform/middleware-setup.ts），
 * 命令拿到的引用已经解析好、附件也已有本地路径。这里只判断引用能不能执行，不碰下载。
 * 引用解析不了就回错误文案，命令在动会话之前先问一次，不留下半截动作。
 */
import type { Quote } from '../inbound.ts';
import type { CommandContext } from './types.ts';
import { isQuoteResolvable } from '../prompt-body.ts';

/** 引用了消息但内容取不到：命令不执行，什么都不动 */
export const QUOTE_UNRESOLVED = '❌ 引用内容取不到，没有执行';

export interface CommandQuote {
  quote: Quote;
}

/**
 * 取命令带来的引用素材。
 *
 * - 没引用 → undefined（命令按原样执行）
 * - 有引用但解析不出（无正文且无附件）→ 错误文案
 * - 正常 → { quote }
 */
export function takeQuote(cmdCtx: CommandContext): CommandQuote | string | undefined {
  const quote = cmdCtx.quote;
  if (quote === undefined) return undefined;
  if (!isQuoteResolvable(quote)) return QUOTE_UNRESOLVED;
  return { quote };
}
