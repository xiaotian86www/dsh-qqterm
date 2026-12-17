/**
 * 入站附件下载中间件 — 在进入命令/普通消息路径前下载当前消息与引用消息附件
 *
 * 结果写入 ctx.state.downloadedFiles 与 ctx.state.downloadedQuoteFiles，供网关适配器
 * 组装 InboundMessage / CommandContext 时补上本地路径；功能层不下载附件。
 * 下载失败不阻断消息（记录告警后放行），确保附件异常不影响正常文本处理。
 */
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { downloadMediaAttachments, downloadQuoteAttachments } from './attachment.ts';
import type { QQTermConfig } from '../config.ts';
import type { Logger, RawAttachment } from '../types.ts';
import { quoteAttachmentsOf } from './inbound-state.ts';
import { errorMessage } from '../errors.ts';

export function attachmentProcessor(config: QQTermConfig, logger: Logger, mediaRoot: string) {
  return async (ctx: MiddlewareContext, next: () => Promise<void>): Promise<void> => {
    const msg = ctx.message as { attachments?: RawAttachment[] };

    try {
      // 当前消息附件
      const downloaded = await downloadMediaAttachments(msg.attachments, config.media, logger, mediaRoot);
      ctx.state.downloadedFiles = downloaded;

      // 引用消息附件：同一套下载逻辑（voice 跳过，ASR 文本来自 quote.attachments）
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
