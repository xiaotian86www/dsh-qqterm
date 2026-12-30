import { isQuoteResolvable } from "../prompt-body.js";
export const QUOTE_UNRESOLVED = '❌ 引用内容取不到，没有执行';
/** 没引用返回 undefined；有引用但解析不出返回错误文案 */
export function takeQuote(cmdCtx) {
    const quote = cmdCtx.quote;
    if (quote === undefined)
        return undefined;
    if (!isQuoteResolvable(quote))
        return QUOTE_UNRESOLVED;
    return { quote };
}
//# sourceMappingURL=quote.js.map