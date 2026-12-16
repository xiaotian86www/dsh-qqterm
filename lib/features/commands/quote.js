import { isQuoteResolvable } from "../prompt-body.js";
/** 引用了消息但内容取不到：命令不执行，什么都不动 */
export const QUOTE_UNRESOLVED = '❌ 引用内容取不到，没有执行';
/**
 * 取命令带来的引用素材。
 *
 * - 没引用 → undefined（命令按原样执行）
 * - 有引用但解析不出（无正文且无附件）→ 错误文案
 * - 正常 → { quote }
 */
export function takeQuote(cmdCtx) {
    const quote = cmdCtx.quote;
    if (quote === undefined)
        return undefined;
    if (!isQuoteResolvable(quote))
        return QUOTE_UNRESOLVED;
    return { quote };
}
//# sourceMappingURL=quote.js.map