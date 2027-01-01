import { downloadMediaAttachments, downloadQuoteAttachments } from "./attachment.js";
import { quoteAttachmentsOf } from "./inbound-state.js";
import { errorMessage } from "../errors.js";
export function attachmentProcessor(config, logger, mediaRoot, isSessionFeatureEnabled) {
    return async (ctx, next) => {
        if (isSessionFeatureEnabled !== undefined && !isSessionFeatureEnabled()) {
            await next();
            return;
        }
        const msg = ctx.message;
        try {
            const downloaded = await downloadMediaAttachments(msg.attachments, config.media, logger, mediaRoot);
            ctx.state.downloadedFiles = downloaded;
            ctx.state.downloadedQuoteFiles = await downloadQuoteAttachments(quoteAttachmentsOf(ctx.state.quote), config.media, logger, mediaRoot);
        }
        catch (err) {
            logger.warn(`qqterm: attachment download failed: ${errorMessage(err)}`);
        }
        await next();
    };
}
//# sourceMappingURL=inbound-attachment.js.map