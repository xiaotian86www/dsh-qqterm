/**
 * 发送端口：出站唯一对外的门。
 *
 * 上层只说一件事：说什么（属于哪个会话可选、这条话能活多久）。发到哪不是业务
 * 参数——整个插件只有一个聊天、只服务唯一绑定用户，目标在装配处绑定，调用点
 * 看不到它。
 *
 * 两个动作按「要不要对方现在做点什么」分：
 *   sendText  一段可切分的正文；会话键只决定顺序与署名，没有会话就进统一队列
 *   sendCard  一张要拿到点击的卡（提问 / 审批 / 确认），键盘必填、不分片；
 *             给了兜底正文时，键盘不可达改发正文并标成降级
 *
 * 两个动作都经过出站队列（outbox）：先试发，只有暂不可用才排队。有效期由调用方
 * 用 ttlMs 给，队列在入队时与每次出队前判断。调用方拿到 queued 就表示「已经交给
 * 队列」，不得再自己补发。
 *
 * 底下三层：
 *   content.ts   内容：按容量成形（纯函数）
 *   delivery.ts  传输：补发 / 降级 / 结局（Fate）
 *   channel.ts   通道：发一条、容量、异常分类、内容类失败的措辞
 *
 * 署名是呈现，只对会话输出成立，所以留在端口：非当前会话的 sendText 加来源行与
 * 尾部动作行，sendCard 只加来源行（卡片不承载回合动作，尾部走会话行入口）。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger, ReplyTarget } from '../types.ts';
import { classifyDeliveryError, createChannel, type QQBotSender } from './channel.ts';
import { createDelivery, type Fate } from './delivery.ts';
import type { DiscardNotice, Outbox } from './outbox.ts';
import { errorMessage } from '../shared/utils.ts';
import { decorateSessionMessage } from './session-source.ts';

export type { QQBotSender } from './channel.ts';
export type { Fate } from './delivery.ts';

/** 署名要用到的会话视图：不依赖 SessionManager，测试可直接给假实现 */
export interface SessionView {
  isCurrent(sessionId: string): boolean;
  titleOf(sessionId: string): string | undefined;
  canArchive(): boolean;
  /** 部署有跨会话引用（sessionReferenceResolver）时才给「引用」入口 */
  canReference?(): boolean;
}

/**
 * 「发一条文本」的最小形状：入站兜底、公告、命令回复这类只有一句话的路径只需要它。
 * 与 Outbound.sendText 同一条实现，保证分片、入队与失败处理只有一份。
 */
export type SendText = (body: string, ttlMs?: number) => Promise<void>;

/** 交互通道只需要「发出去并知道结局」这两个动作 */
export type ChannelSender = Pick<Outbound, 'sendText' | 'sendCard'>;

/** 不设有效期：放在 sendText 的 ttlMs 位置 */
export const NO_TTL = -1;

/** 发送端口：说一段话，或者要求对方做一个动作 */
export interface Outbound {
  /** 一段正文；ttlMs 小于 0 表示不过期，session 决定顺序与署名，没有会话就进统一队列 */
  sendText(text: string, ttlMs?: number, session?: string): Promise<Fate>;
  /**
   * 一张卡：键盘必填；ttlMs 小于 0 表示不过期，fallback 是键盘不可达时改发的正文。
   */
  sendCard(
    text: string,
    keyboard: InlineKeyboard,
    ttlMs?: number,
    session?: string,
    fallback?: string,
  ): Promise<Fate>;
  /** 网络恢复：按会话补发积压 */
  flush(): Promise<void>;
  /**
   * 媒体（图片、文件）：与正文同一条会话时间线、同一套失败处理。
   * task 只负责发出去，失败原样抛出；网络类失败重试一次后入队，
   * 内容类失败如实返回，给了 onDiscard 就再由调用方说清哪一件没送到。
   */
  sendMedia(sessionId: string, task: () => Promise<unknown>, onDiscard?: DiscardNotice): Promise<Fate>;
  /** 渠道失效：丢掉积压 */
  drop(): void;
}

export interface CreateOutboundOptions {
  bot: QQBotSender;
  /** 唯一绑定用户的 openid：出站只会发给他 */
  peer: string;
  /** 容量覆盖；生产不传，测试注入小值 */
  limit?: number;
  /** 失败日志 */
  logger?: Logger;
  /** 署名与时间线；没有会话概念的场景不给 */
  sessions?: SessionView;
  /** 出站队列：所有投递都经过它 */
  outbox: Outbox;
}

/** 组装发送端口：持有通道、会话视图与失败队列 */
export function createOutbound(options: CreateOutboundOptions): Outbound {
  const { bot, peer, logger, sessions, outbox } = options;
  const channel = createChannel(bot, options.limit === undefined ? {} : { limit: options.limit });
  const delivery = createDelivery({
    channel,
    outbox,
    ...(logger === undefined ? {} : { logger }),
  });
  // 平台目标由端口自己拿：上层永远不构造、不传递它
  const target: ReplyTarget = { scope: 'c2c', targetId: peer };

  /** 呈现：非当前会话加来源行；回合正文再加尾部动作行 */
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

  /** 媒体任务的一次尝试：与正文一样只重试网络类失败；其余失败原样交给发送层 */
  const attemptMedia = async (task: () => Promise<unknown>): Promise<void> => {
    try {
      await task();
    } catch (err) {
      if (classifyDeliveryError(err) !== 'transient') throw err;
      logger?.warn(`qqterm: media 发送失败，重试一次: ${errorMessage(err)}`);
      await task();
    }
  };

  /** 媒体投递：结局用与 sendText 相同的说法 */
  const deliverMedia = async (
    sessionId: string,
    task: () => Promise<unknown>,
    onDiscard?: DiscardNotice,
  ): Promise<Fate> => {
    const outcome = await outbox.deliver(sessionId, 'media', () => attemptMedia(task), {
      ...(onDiscard === undefined ? {} : { onDiscard }),
    });
    if (outcome === 'sent') return { state: 'delivered' };
    if (outcome === 'queued') return { state: 'queued' };
    if (outcome === 'broken') return { state: 'undelivered', reason: 'unavailable' };
    return { state: 'undelivered', reason: outcome };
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
    sendMedia: (sessionId, task, onDiscard) => deliverMedia(sessionId, task, onDiscard),
    flush: async () => {
      await outbox.flush();
    },
    drop: () => {
      outbox.clear();
    },
  };
}
