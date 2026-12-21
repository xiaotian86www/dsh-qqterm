/** 引用与附件在进入功能层前已解析好，这里不碰下载；解析不了先回错误，命令在动会话前不执行 */
import type { Quote } from '../inbound.ts';
import type { CommandContext } from './types.ts';
import { isQuoteResolvable } from '../prompt-body.ts';

/** 引用了消息但内容取不到：命令不执行，什么都不动 */
export const QUOTE_UNRESOLVED = '❌ 引用内容取不到，没有执行';

export interface CommandQuote {
  quote: Quote;
}

/** 没引用返回 undefined；有引用但解析不出返回错误文案 */
export function takeQuote(cmdCtx: CommandContext): CommandQuote | string | undefined {
  const quote = cmdCtx.quote;
  if (quote === undefined) return undefined;
  if (!isQuoteResolvable(quote)) return QUOTE_UNRESOLVED;
  return { quote };
}
