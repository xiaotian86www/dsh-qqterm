// 发送端口：出站唯一对外的门；目标在装配处绑定，调用点看不到。
// 署名是呈现：只对非当前会话的文本加来源行与尾部动作行，卡片只加来源行。
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger, ReplyTarget } from '../types.ts';
import { createChannel, type QQBotSender } from './channel.ts';
import { createDelivery, type Fate } from './delivery.ts';
import type { DiscardNotice, Outbox } from './outbox.ts';
import { decorateSessionMessage } from './session-source.ts';

export type { QQBotSender } from './channel.ts';
export type { Fate } from './delivery.ts';

export interface SessionView {
  isCurrent(sessionId: string): boolean;
  titleOf(sessionId: string): string | undefined;
  canArchive(): boolean;
  canReference?(): boolean;
}

export type SendText = (body: string, ttlMs?: number) => Promise<void>;

export type ChannelSender = Pick<Outbound, 'sendText' | 'sendCard'>;

export const NO_TTL = -1;

export interface Outbound {
  sendText(text: string, ttlMs?: number, session?: string): Promise<Fate>;
  sendCard(
    text: string,
    keyboard: InlineKeyboard,
    ttlMs?: number,
    session?: string,
    fallback?: string,
  ): Promise<Fate>;
  flush(): Promise<void>;
  /** 平台动作（媒体、ack、面板…）也走同一条队列：label 只进日志，sessionId 决定排哪条队。 */
  sendTask(
    sessionId: string | undefined,
    label: string,
    task: () => Promise<unknown>,
    onDiscard?: DiscardNotice,
  ): Promise<Fate>;
  drop(): void;
}

export interface CreateOutboundOptions {
  bot: QQBotSender;
  peer: string;
  limit?: number;
  logger?: Logger;
  sessions?: SessionView;
  outbox: Outbox;
}

export function createOutbound(options: CreateOutboundOptions): Outbound {
  const { bot, peer, logger, sessions, outbox } = options;
  const channel = createChannel(bot, options.limit === undefined ? {} : { limit: options.limit });
  const delivery = createDelivery({
    channel,
    outbox,
    ...(logger === undefined ? {} : { logger }),
  });
  const target: ReplyTarget = { scope: 'c2c', targetId: peer };

  const present = (body: string, session: string | undefined, withFooter: boolean): string => {
    if (session === undefined || sessions === undefined || sessions.isCurrent(session)) return body;
    return decorateSessionMessage(
      body,
      session,
      sessions.titleOf(session),
      sessions.canArchive(),
      sessions.canReference?.() ?? false,
      withFooter,
    );
  };

  return {
    sendText: async (text, ttlMs = NO_TTL, session) => delivery.deliver({
      target,
      text: present(text, session, true),
      kind: 'text',
      ...(session === undefined ? {} : { sessionId: session }),
      ...(ttlMs >= 0 ? { ttlMs } : {}),
    }),
    sendCard: async (text, keyboard, ttlMs = NO_TTL, session, fallback) => delivery.deliver({
      target,
      text: present(text, session, false),
      kind: 'card',
      keyboard,
      ...(session === undefined ? {} : { sessionId: session }),
      ...(fallback === undefined ? {} : { fallback: present(fallback, session, false) }),
      ...(ttlMs >= 0 ? { ttlMs } : {}),
    }),
    sendTask: (sessionId, label, task, onDiscard) => delivery.deliver({
      target,
      kind: 'task',
      label,
      task,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(onDiscard === undefined ? {} : { onDiscard }),
    }),
    flush: async () => {
      await outbox.flush();
    },
    drop: () => {
      outbox.clear();
    },
  };
}
