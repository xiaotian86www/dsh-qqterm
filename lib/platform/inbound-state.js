import { classifyContentType } from "./attachment.js";
/** 引用正文的平台取用上限；store 正文达到此长度时可能只是恰好满长，只能按截断副本处理。 */
export const QUOTE_CONTENT_LIMIT = 2000;
/** 下载结果按原附件下标配对：同名同类型的多个附件也能各配各的本地路径。 */
export function downloadedFileAt(files, index) {
    return files?.find(file => file.index === index);
}
export function isQuoteTruncated(quote) {
    return quote.source === 'store' && (quote.entry?.content?.length ?? 0) >= QUOTE_CONTENT_LIMIT;
}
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