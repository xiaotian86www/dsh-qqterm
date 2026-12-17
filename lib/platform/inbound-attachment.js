import { downloadMediaAttachments, downloadQuoteAttachments } from "./attachment.js";
import { quoteAttachmentsOf } from "./inbound-state.js";
import { errorMessage } from "../errors.js";
export function attachmentProcessor(config, logger, mediaRoot) {
    return async (ctx, next) => {
        const msg = ctx.message;
        try {
            // 当前消息附件
            const downloaded = await downloadMediaAttachments(msg.attachments, config.media, logger, mediaRoot);
            ctx.state.downloadedFiles = downloaded;
            // 引用消息附件：同一套下载逻辑（voice 跳过，ASR 文本来自 quote.attachments）
            ctx.state.downloadedQuoteFiles = await downloadQuoteAttachments(quoteAttachmentsOf(ctx.state.quote), config.media, logger, mediaRoot);
        }
        catch (err) {
            logger.warn(`qqterm: attachment download failed: ${errorMessage(err)}`);
        }
        await next();
    };
}
//# sourceMappingURL=inbound-attachment.js.map