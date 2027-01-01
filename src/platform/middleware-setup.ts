import type { QQBot } from '@tencent-connect/qqbot-nodejs';
import {
  errorHandler,
  messageFilter,
  accessPolicy,
  contentSanitizer,
  rateLimiter,
  typingIndicator,
  quoteRef,
  envelopeFormatter,
} from '@tencent-connect/qqbot-nodejs';
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { attachmentProcessor } from './inbound-attachment.ts';
import { replyRecorder } from './reply-recorder.ts';
import type { ReplyStore } from './reply-store.ts';
import { QUOTE_CONTENT_LIMIT } from './inbound-state.ts';

export interface MiddlewareSetupOptions {
  bot: QQBot;
  config: QQTermConfig;
  logger: Logger;
  replyStore: ReplyStore;
  mediaRoot: string;
  isSessionFeatureEnabled?: () => boolean;
}

export function setupMiddlewares(options: MiddlewareSetupOptions): void {
  const { bot, config, logger, replyStore, mediaRoot } = options;
  bot.use(errorHandler());

  bot.use(messageFilter({ skipSelfEcho: false }));

  const owner = config.access.owner.trim();
  bot.use(accessPolicy({
    c2c: {
      mode: 'allowlist',
      allow: owner === '' ? [] : [owner],
    },
    group: {
      mode: 'disabled',
    },
    onBlock: (mCtx, reason) => {
      if (owner === '') {
        logger.info(`qqterm: 未配置白名单用户，已拒绝私聊: sender=${mCtx.message.senderId ?? '(missing)'}`);
        return;
      }
      if (config.debug) {
        logger.debug(`Access blocked: ${reason} sender=${mCtx.message.senderId ?? '(missing)'}`);
      }
    },
  }));

  bot.use(replyRecorder(replyStore));

  bot.use(contentSanitizer({
    parseFaceTags: true,
  }));

  bot.use(rateLimiter());

  // 命令与普通消息都在功能层取这份引用，必须在入站入口之前准备好。
  bot.use(quoteRef({
    maxSize: 500,
    preferMsgElements: true,
    contentLimit: QUOTE_CONTENT_LIMIT,
  }));

  // 进入功能层前附件必须已落盘，功能层只读 localPath。
  bot.use(attachmentProcessor(config, logger, mediaRoot, options.isSessionFeatureEnabled));

  bot.use(typingIndicator());

  bot.use(envelopeFormatter({
    includeQuote: true,
    includeSender: true,
  }));
}
