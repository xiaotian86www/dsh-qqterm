/**
 * 传输层：把一段已经成形的话交给通道，并决定「没送到」之后怎么办。
 *
 * 它只认请求里的东西：正文、可选键盘与兜底、哪条会话、是哪种话（sendText 可排队 /
 * sendCard 不可排队）。容量来自 Channel，异常分类与失败措辞来自 channel.ts 的纯函数，
 * 这一层不解析平台错误码，也不再改一个字的内容。
 *
 * 补发只有一条规则：能等的等。属于某个会话的正文失败就入队，**一条消息是一个队列项**，
 * 恢复后从断点续发——已经送达的片不重发；没有会话的正文（命令回复、公告、路由提示）
 * 不补发，它回的是当下这句话，几分钟后才冒出来是噪声。一次交互（sendCard）同样不能
 * 补发：重连后按钮对应的状态早就不在了，失败必须回到调用方。键盘不可达时若调用方给了
 * 兜底正文，就发兜底并标成降级——用户至少拿到了下一步。
 *
 * 内容类失败（超长、风控）不重试、不补发：把证据留进日志，说一次事实，这条消息到此
 * 为止——同一段正文的后续分片多半撞同一处限制，逐片重说一遍只是刷屏。
 *
 * 顺序上有一个刻意的例外：卡片不受会话 FIFO 约束，正文还压在队列里时也立刻发。卡片的
 * 有效期由发起方掌握（提问会被超时取消、确认卡对应一个动作），晚到的按钮等于让用户对着
 * 作废的东西点；宁可让来龙去脉（还在队列里的正文）后到，也不让动作入口迟到。
 */
import type { Logger, ReplyTarget } from '../types.ts';
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import { renderPrompt, renderText, type Frame } from './content.ts';
import { classifyDeliveryError, noticeFor, type Channel, type ChannelFault } from './channel.ts';
import type { Outbox } from './outbox.ts';
import { longestInlineTag } from './chunker.ts';
import { errorMessage } from '../shared/utils.ts';

/**
 * 一次投递。
 *
 * 两种话的形状不同，就用判别联合固定下来：sendCard 一定有键盘，sendText 一定有
 * 正文。调用方拿不到「sendCard 没键盘」这种半成品。
 */
export type DeliveryRequest =
  | {
    readonly kind: 'text';
    readonly target: ReplyTarget;
    readonly text: string;
    /** 保序与补发用的会话键；没有会话就不排队，只直发 */
    readonly sessionId?: string;
  }
  | {
    readonly kind: 'card';
    readonly target: ReplyTarget;
    readonly text: string;
    readonly keyboard: InlineKeyboard;
    /** 键盘不可达时改发的正文 */
    readonly fallback?: string;
    /** 只用来定位日志 */
    readonly sessionId?: string;
  };

/**
 * 一次投递的结局：调用方要判的不是「有没有抛错」，而是「用户看到没有」。
 *
 * degraded 是卡片专属的事实：按钮没送到，改发的正文送到了。发起方据此决定还要不要
 * 等一个点击（等一个不存在的按钮没有意义）。
 */
export type Fate =
  | { readonly state: 'delivered'; readonly degraded?: 'keyboard' }
  | { readonly state: 'queued' }
  | { readonly state: 'undelivered'; readonly reason: ChannelFault };

export interface DeliveryOptions {
  readonly channel: Channel;
  /** 失败日志；命令回复路径可以不给 */
  readonly logger?: Logger;
  /** 给了才能入队；命令回复不需要 */
  readonly outbox?: Outbox;
}

export interface Delivery {
  deliver(request: DeliveryRequest): Promise<Fate>;
}

/** 最长的 http(s) 链接：平台的链接长度限制独立于整条消息长度 */
function longestLink(text: string): number {
  let longest = 0;
  for (const match of text.matchAll(/https?:\/\/\S+/g)) longest = Math.max(longest, match[0].length);
  return longest;
}

/** 日志里的定位：话的类型 + 会话短 id */
function labelOf(request: DeliveryRequest): string {
  if (request.sessionId === undefined) return request.kind;
  return `${request.kind} ${request.sessionId.slice(0, 8)}`;
}

export function createDelivery(options: DeliveryOptions): Delivery {
  const { channel, logger, outbox } = options;

  /** 发一条：网络类失败重试一次，其余原样抛出。重试只在这一层做，队列不再重试一遍 */
  const sendFrame = async (target: ReplyTarget, frame: Frame, label: string): Promise<void> => {
    const run = () => channel.send(target, frame);
    try {
      await run();
    } catch (err) {
      if (classifyDeliveryError(err) !== 'transient') throw err;
      logger?.warn(`qqterm: ${label} failed, retrying once: ${errorMessage(err)}`);
      await run();
    }
  };

  /** 内容类失败：把「为什么还超长」的证据留进日志。卡片同样要有，它不可切分 */
  const diagnose = (fault: ChannelFault, frame: Frame, label: string): void => {
    if (fault !== 'oversize') return;
    logger?.warn(
      `qqterm: ${label} still too long after splitting `
      + `(piece ${frame.markdown.length} chars, capacity ${channel.capacity}, `
      + `longest inline tag ${longestInlineTag(frame.markdown)}, `
      + `longest link ${longestLink(frame.markdown)})`,
    );
  };

  /** 内容类失败：按通道给定的措辞告知一次；重试与入队都不经过这条 */
  const tell = async (target: ReplyTarget, fault: ChannelFault): Promise<void> => {
    const notice = noticeFor(fault);
    if (notice === undefined) return;
    try {
      await channel.send(target, { markdown: notice });
    } catch (err) {
      logger?.warn(`qqterm: failure notice not delivered: ${errorMessage(err)}`);
    }
  };

  /** 直发：逐片发，失败留证据、说一次事实后如实返回 */
  const direct = async (
    target: ReplyTarget,
    frames: readonly Frame[],
    label: string,
  ): Promise<Fate> => {
    for (const frame of frames) {
      try {
        await sendFrame(target, frame, label);
      } catch (err) {
        const fault = classifyDeliveryError(err);
        diagnose(fault, frame, label);
        await tell(target, fault);
        return { state: 'undelivered', reason: fault };
      }
    }
    return { state: 'delivered' };
  };

  /**
   * 排队：一个队列项就是一条消息。重试与补发都执行同一个 run，从断点继续，
   * 已送达的片不会再发一遍；内容类失败终止这条消息并说一次事实。
   */
  const sendQueued = async (
    target: ReplyTarget,
    frames: readonly Frame[],
    sessionId: string,
    label: string,
  ): Promise<Fate> => {
    let sent = 0;
    let rejected: Frame | undefined;
    const run = async (): Promise<void> => {
      while (sent < frames.length) {
        const frame = frames[sent]!;
        try {
          await sendFrame(target, frame, label);
        } catch (err) {
          rejected = frame;
          throw err;
        }
        sent += 1;
      }
    };
    // 补发时被判死的那条由队列丢弃，用户仍要收到一次事实说明
    const onDrop = (fault: ChannelFault) => tell(target, fault);
    const outcome = await outbox!.deliver(sessionId, label, run, onDrop);
    if (outcome === 'sent') return { state: 'delivered' };
    if (outcome === 'queued') return { state: 'queued' };
    if (outcome === 'broken') return { state: 'undelivered', reason: 'unavailable' };

    // 内容类失败：这条消息到此为止，剩下的片不再发
    diagnose(outcome, rejected ?? frames[sent]!, label);
    await tell(target, outcome);
    return { state: 'undelivered', reason: outcome };
  };

  /** 一张卡：不排队、不等重连；失败留证据，给了兜底就改发正文 */
  const sendCard = async (request: DeliveryRequest & { kind: 'card' }): Promise<Fate> => {
    const { target } = request;
    const label = labelOf(request);
    const frame = renderPrompt(request.text, channel.capacity, request.keyboard)[0]!;

    try {
      await sendFrame(target, frame, label);
      return { state: 'delivered' };
    } catch (err) {
      const fault = classifyDeliveryError(err);
      diagnose(fault, frame, label);
      if (request.fallback === undefined) return { state: 'undelivered', reason: fault };
      // 键盘通道不可用时正文仍要有下一步（例如「发 /retry」），不能静默丢消息
      logger?.warn(`qqterm: ${label} keyboard failed, falling back to text: ${errorMessage(err)}`);
      const fallback = await direct(target, renderText(request.fallback, channel.capacity), label);
      return fallback.state === 'delivered' ? { state: 'delivered', degraded: 'keyboard' } : fallback;
    }
  };

  const deliver = async (request: DeliveryRequest): Promise<Fate> => {
    // 卡片有意插队：它是「现在要一个动作」，不是一段可以等的话
    if (request.kind === 'card') return sendCard(request);

    const { target, text } = request;
    const label = labelOf(request);
    const frames = renderText(text, channel.capacity);
    if (frames.length === 0) return { state: 'delivered' };

    // 只有能等的话才入队：没有会话的正文回的是当下这句话
    if (outbox !== undefined && request.sessionId !== undefined) {
      return sendQueued(target, frames, request.sessionId, label);
    }
    return direct(target, frames, label);
  };

  return { deliver };
}
