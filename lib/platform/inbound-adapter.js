import { downloadedFileAt, isQuoteTruncated, quoteAttachmentsOf } from "./inbound-state.js";
import { classifyContentType } from "./attachment.js";
/** 平台把没有正文的引用标成这个字符串 */
const EMPTY_QUOTE_TEXT = '[empty message]';
function attachmentOf(content, filename, url, state, index, asrText) {
    const kind = classifyContentType(content);
    const local = downloadedFileAt(state.downloadedFiles, index);
    const voice = kind === 'voice'
        ? state.processedAttachments?.find(item => item.type === 'voice' && (filename === '' || item.filename === filename))
        : undefined;
    const transcript = voice?.voiceText ?? asrText;
    return {
        kind,
        filename,
        ...(url === undefined || url === '' ? {} : { url }),
        ...(local === undefined ? {} : { localPath: local.localPath }),
        ...(voice?.size === undefined ? {} : { size: voice.size }),
        ...(voice?.duration === undefined ? {} : { seconds: voice.duration }),
        ...(transcript === undefined || transcript === '' ? {} : { transcript }),
    };
}
function attachmentsOf(ctx) {
    const state = ctx.state;
    return (ctx.message.attachments ?? []).map((attachment, index) => attachmentOf(attachment.content_type, attachment.filename ?? '', attachment.url, state, index, attachment.asr_refer_text));
}
function quoteOf(state) {
    const quote = state.quote;
    if (quote === undefined)
        return undefined;
    // 取不到的引用按空处理：正文与附件都空，下游只看到「没有内容」
    if (quote.source === 'none')
        return { text: '', truncated: false, attachments: [] };
    const text = (quote.text ?? quote.entry?.content ?? '').trim();
    return {
        text: text === EMPTY_QUOTE_TEXT ? '' : text,
        truncated: isQuoteTruncated(quote),
        // 引用附件已经在链路上下载过：按原附件下标补本地路径，正文才能直接引用文件
        attachments: quoteAttachmentsOf(quote, state.downloadedQuoteFiles),
    };
}
/** 普通消息（也会喂给回答截获） */
export function toInboundMessage(ctx) {
    const quote = quoteOf(ctx.state);
    return {
        text: ctx.message.content ?? '',
        attachments: attachmentsOf(ctx),
        ...(quote === undefined ? {} : { quote }),
    };
}
//# sourceMappingURL=inbound-adapter.js.map