/**
 * SDK 中间件编排
 *
 * 只保留平台入口的过滤、清洗、限流、引用解析与附件下载；命令解析、回答拦截、
 * 并发排队与未知指令都在功能层入站入口完成，最终消息统一由 bot.on('message') 处理。
 */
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
import { attachmentProcessor } from '../middleware/attachment.ts';
import { replyRecorder } from '../middleware/reply-recorder.ts';
import type { ReplyStore } from '../transport/reply-store.ts';
import { QUOTE_CONTENT_LIMIT } from './inbound-adapter.ts';

/** setupMiddlewares 的依赖（位置参数一多就会数错，收成一个对象） */
export interface MiddlewareSetupOptions {
  bot: QQBot;
  config: QQTermConfig;
  logger: Logger;
  replyStore: ReplyStore;
}

export function setupMiddlewares(options: MiddlewareSetupOptions): void {
  const { bot, config, logger, replyStore } = options;
  // 1. 错误兜底（最外层洋葱皮）
  bot.use(errorHandler());

  // 2. 消息过滤：bot 回声 + 消息去重
  bot.use(messageFilter({ skipSelfEcho: false }));

  // 3. 访问控制：唯一白名单用户，空 owner = 拒绝所有人（fail-closed）
  //    只放行 C2C 私聊：群聊消息在入口处直接拦掉，不进入后续链路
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

  // 3.5. 被动回复凭证：登记 msgId；所有入站消息都会走到 bot.on('message')
  bot.use(replyRecorder(replyStore));

  // 4. 内容清洗（去 @marker、表情标签、多余空白）
  bot.use(contentSanitizer({
    parseFaceTags: true,
  }));

  // 5. 三层限流（发送者 / 会话 / 全局）
  bot.use(rateLimiter());

  // 5.5. 引用消息解析（记录 + 解析被引用原文）
  //      命令与普通消息都在功能层取这份引用，必须在入站入口之前准备好。
  bot.use(quoteRef({
    maxSize: 500,
    preferMsgElements: true,
    // 与 prompt-body 的 QUOTE_CONTENT_LIMIT 一致，store 命中时才判得出是否被截断
    contentLimit: QUOTE_CONTENT_LIMIT,
  }));

  // 5.6. 附件下载（当前消息与引用附件）：进入功能层前附件都已落盘，功能层只读 localPath。
  bot.use(attachmentProcessor(config, logger));

  // 6. C2C 输入状态指示
  bot.use(typingIndicator());

  // 7. 上下文组装（将 quote + sender 组成 envelope）
  bot.use(envelopeFormatter({
    includeQuote: true,
    includeSender: true,
  }));
}
