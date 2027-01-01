import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { downloadMediaAttachments, downloadQuoteAttachments } from './attachment.ts';
import type { QQTermConfig } from '../config.ts';
import type { Logger, RawAttachment } from '../types.ts';
import { quoteAttachmentsOf } from './inbound-state.ts';
import { errorMessage } from '../errors.ts';

export function attachmentProcessor(
  config: QQTermConfig,
  logger: Logger,
  mediaRoot: string,
  isSessionFeatureEnabled?: () => boolean,
) {
  return async (ctx: MiddlewareContext, next: () => Promise<void>): Promise<void> => {
    if (isSessionFeatureEnabled !== undefined && !isSessionFeatureEnabled()) {
      await next();
      return;
    }
    const msg = ctx.message as { attachments?: RawAttachment[] };

    try {
      const downloaded = await downloadMediaAttachments(msg.attachments, config.media, logger, mediaRoot);
      ctx.state.downloadedFiles = downloaded;

      ctx.state.downloadedQuoteFiles = await downloadQuoteAttachments(
        quoteAttachmentsOf(ctx.state.quote),
        config.media,
        logger,
        mediaRoot,
      );
    } catch (err) {
      logger.warn(`qqterm: attachment download failed: ${errorMessage(err)}`);
    }

    await next();
  };
}
