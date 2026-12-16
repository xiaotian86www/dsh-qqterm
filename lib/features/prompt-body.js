export const QUOTE_BEGIN = '[Quoted message begins]';
export const QUOTE_END = '[Quoted message ends]';
export const CURRENT_MARK = '[Current message]';
export const REFERENCE_MARK = '[Reference attachments]';
/** 引用正文的平台侧取用上限：store 命中且正文达到该长度时视为截断副本，渲染补省略号 */
export const QUOTE_CONTENT_LIMIT = 2000;
const ENVELOPE_MARKS = new Set([QUOTE_BEGIN, QUOTE_END, CURRENT_MARK, REFERENCE_MARK]);
/** 引用正文 */
export function quoteTextOf(quote) {
    return (quote?.text ?? '').trim();
}
/** 引用是否有可用内容（正文或附件）：命令据此决定执行还是回「取不到」 */
export function isQuoteResolvable(quote) {
    return quoteTextOf(quote) !== '' || (quote?.attachments.length ?? 0) > 0;
}
/** 被引用正文里整行等于信封标记时加反斜杠：引用内容不能伪造信封边界 */
export function neutralizeQuoteMarkers(text) {
    return text
        .split('\n')
        .map(line => (ENVELOPE_MARKS.has(line.trim()) ? `\\${line}` : line))
        .join('\n');
}
/**
 * 引用块。`hasCurrentText` 为 false 时（命令只带引用）不写 `[Current message]`，
 * 免得正文位置留下一个空信封。
 */
export function buildQuotePart(quote, options) {
    const text = quoteTextOf(quote);
    if (text === '')
        return '';
    const body = neutralizeQuoteMarkers(text) + (quote?.truncated === true ? '…' : '');
    const block = `${QUOTE_BEGIN}\n${body}\n${QUOTE_END}`;
    return options.hasCurrentText ? `${block}\n${CURRENT_MARK}\n` : block;
}
/** 引用附件段（不含结尾空行）；语音没有转写时不输出悬空条目 */
export function quoteAttachmentLines(quote) {
    const attachments = quote?.attachments ?? [];
    const items = [];
    for (const attachment of attachments) {
        if (attachment.kind === 'voice') {
            if (attachment.transcript)
                items.push(`  - Voice: ${attachment.transcript}`);
            continue;
        }
        items.push(`  - ${renderMediaLine(attachment.kind, attachment.filename, attachment.localPath, attachment.url, attachment.size)}`);
    }
    return items.length === 0 ? [] : [REFERENCE_MARK, ...items];
}
/** 引用附件段，带结尾空行（拼在正文最前面用） */
export function buildQuoteAttachmentBlock(quote) {
    const lines = quoteAttachmentLines(quote);
    return lines.length === 0 ? '' : `${lines.join('\n')}\n\n`;
}
/** 一条 prompt 的完整正文：引用附件段 + 引用块 + 命令文本 */
export function buildPromptBody(input) {
    const attachmentBlock = buildQuoteAttachmentBlock(input.quote);
    const quotePart = buildQuotePart(input.quote, { hasCurrentText: input.text.trim() !== '' });
    return `${attachmentBlock}${quotePart}${input.text}`;
}
/**
 * 渲染单个媒体附件（image/video/file）的上下文行内容，不含列表前缀。
 * 当前消息与引用消息共用，保证附件格式统一。语音不在此处理。
 */
export function renderMediaLine(kind, filename, localPath, url, size) {
    switch (kind) {
        case 'image':
            return localPath
                ? `Image: ${localPath}`
                : `Image: ${url ?? filename ?? 'image'}`;
        case 'video':
            return localPath
                ? `Video: ${localPath}`
                : `Video: ${filename ?? 'video'} (download failed)`;
        case 'file':
            return localPath
                ? `File: ${localPath}`
                : `File: ${filename ?? 'file'} (${formatFileSize(size ?? 0)})`;
    }
}
export function formatFileSize(bytes) {
    if (bytes < 1024)
        return `${bytes}B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
//# sourceMappingURL=prompt-body.js.map