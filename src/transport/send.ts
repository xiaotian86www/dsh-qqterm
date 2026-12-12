// 发送端口：出站唯一对外的门；发给谁在装配处绑定，调用点看不到。
// 内容只回答「说什么」，队列键只回答「算到哪条会话」；署名在调用之前由功能层成形（装配时注入 decorate）。
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger, ReplyTarget } from '../types.ts';
import { createChannel, type QQBotSender } from './channel.ts';
import { createDelivery, type SendResult } from './delivery.ts';
import type { Outbox } from './outbox.ts';

export type { QQBotSender } from './channel.ts';
export type { SendResult, DropReason } from './delivery.ts';

export interface SessionView {
  isCurrent(sessionId: string): boolean;
  titleOf(sessionId: string): string | undefined;
  canArchive(): boolean;
  canReference?(): boolean;
}

export type SendText = (body: string, ttlMs?: number) => Promise<void>;

/** 队列归属：只有一条不透明的键，投递层不知道它是不是宿主会话。 */
export interface Origin {
  readonly key: string;
}

/** 会话 id 只是队列键的一种来源；没有归属的动作传 undefined。 */
export function originOf(sessionId: string | undefined): Origin | undefined {
  return sessionId === undefined ? undefined : { key: sessionId };
}

export type Content =
  | { readonly kind: 'text'; readonly markdown: string }
  | {
    readonly kind: 'card';
    readonly markdown: string;
    readonly keyboard: InlineKeyboard;
    /** 键盘送不到时改发的正文；不填表示没有替身，卡片送不到就是没送到 */
    readonly fallback?: string;
  }
  | {
    readonly kind: 'media';
    /** 用户看到的名字（文件名 / 「图片」），只用于丢弃告知与日志 */
    readonly name: string;
    readonly run: () => Promise<unknown>;
  }
  | {
    readonly kind: 'action';
    readonly name: string;
    readonly run: () => Promise<unknown>;
  };

export interface SendOptions {
  /** 不填表示不过期（卡片等要一直能点） */
  readonly ttlMs?: number;
}

export interface Send {
  send(origin: Origin | undefined, content: Content, options?: SendOptions): Promise<SendResult>;
}

export type ChannelSender = Pick<Outbound, 'send'>;

export interface Outbound extends Send {
  flush(): Promise<void>;
  drop(): void;
}

export interface CreateOutboundOptions {
  bot: QQBotSender;
  peer: string;
  limit?: number;
  logger?: Logger;
  outbox: Outbox;
  /** 非当前会话的来源行与尾部动作：由功能层提供，投递层只调用，不判会话状态。 */
  decorate?: (origin: Origin, content: Content) => Content;
}

export function createOutbound(options: CreateOutboundOptions): Outbound {
  const { bot, peer, logger, outbox, decorate } = options;
  const channel = createChannel(bot, options.limit === undefined ? {} : { limit: options.limit });
  const delivery = createDelivery({
    channel,
    outbox,
    ...(logger === undefined ? {} : { logger }),
  });
  const target: ReplyTarget = { scope: 'c2c', targetId: peer };

  return {
    send: async (origin, content, sendOptions) => {
      const shown = origin !== undefined && decorate !== undefined ? decorate(origin, content) : content;
      const ttlMs = sendOptions?.ttlMs;
      return delivery.deliver({
        target,
        content: shown,
        ...(origin === undefined ? {} : { origin }),
        ...(ttlMs === undefined || ttlMs < 0 ? {} : { ttlMs }),
      });
    },
    flush: async () => {
      await outbox.flush();
    },
    drop: () => {
      outbox.clear();
    },
  };
}
