/**
 * 入站中间件与功能层之间共享的 ctx.state 形状
 *
 * SDK 的 ctx.state 是任意对象，字段全靠中间件之间约定。这里把「谁写、谁读」
 * 集中声明一次：写的一方 cast 成 InboundState，读的一方不用再猜字段名。
 */
import { classifyContentType } from "./attachment.js";
/**
 * 引用附件 → 入站契约的附件
 *
 * 下载中间件与平台适配器共用这一份换算：类型判定只有一处，适配器只补本地路径。
 */
export function quoteAttachmentsOf(quote) {
    return (quote?.attachments ?? []).map((attachment) => {
        const kind = classifyContentType(attachment.contentType);
        return {
            kind,
            filename: attachment.filename ?? '',
            ...(attachment.url === undefined || attachment.url === '' ? {} : { url: attachment.url }),
            ...(attachment.asrText === undefined || attachment.asrText === '' ? {} : { transcript: attachment.asrText }),
        };
    });
}
//# sourceMappingURL=inbound-state.js.map