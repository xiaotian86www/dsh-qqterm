/**
 * 入站中间件与功能层之间共享的 ctx.state 形状
 *
 * SDK 的 ctx.state 是任意对象，字段全靠中间件之间约定。这里把「谁写、谁读」
 * 集中声明一次：写的一方 cast 成 InboundState，读的一方不用再猜字段名。
 */
import { classifyContentType } from "./attachment.js";
/** 引用正文的平台侧取用上限：store 命中且正文达到该长度时视为截断副本 */
export const QUOTE_CONTENT_LIMIT = 2000;
/** 下载结果按原附件下标配对：同名同类型的多个附件也能各配各的本地路径 */
export function downloadedFileAt(files, index) {
    return files?.find(file => file.index === index);
}
/** store 命中且正文达到平台取用上限：平台存的是截断副本 */
export function isQuoteTruncated(quote) {
    return quote.source === 'store' && (quote.entry?.content?.length ?? 0) >= QUOTE_CONTENT_LIMIT;
}
/**
 * 引用附件 → 入站契约的附件
 *
 * 下载中间件与平台适配器共用这一份换算：类型判定只有一处；传入下载结果时按原附件下标补本地路径。
 */
export function quoteAttachmentsOf(quote, downloaded) {
    return (quote?.attachments ?? []).map((attachment, index) => {
        const kind = classifyContentType(attachment.contentType);
        const local = downloadedFileAt(downloaded, index);
        return {
            kind,
            filename: attachment.filename ?? '',
            ...(attachment.url === undefined || attachment.url === '' ? {} : { url: attachment.url }),
            ...(local === undefined ? {} : { localPath: local.localPath }),
            ...(attachment.asrText === undefined || attachment.asrText === '' ? {} : { transcript: attachment.asrText }),
        };
    });
}
//# sourceMappingURL=inbound-state.js.map