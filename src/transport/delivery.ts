/**
 * 传输层：把一段已经成形的话交给队列，并决定「没送到」之后怎么办。
 *
 * 它只认请求里的东西：正文、可选键盘与兜底、哪条会话、是哪种话、这条话能活多久。
 * 容量来自 Channel，异常分类与失败措辞来自 channel.ts 的纯函数，这一层不解析平台
 * 错误码，也不再改一个字的内容。
 *
 * 所有话都走队列：会话输出排在该会话的 FIFO 上；没有会话的（命令回复、公告、
 * 入站兜底）共用 UNSCOPED_KEY 那一条 FIFO。队列是发送层唯一的入口与断点——
 * 先试发，只有暂不可用才真的排队；成功不额外等待。
 *
 * 有效期由发起方给（ttlMs），队列只执行：入队时已过期就不排，出队前过期就跳过。
 * 卡片同样排队，键盘不可达时的纯文本兜底在一个队列项里完成，不会变成两条消息。
 *
 * 媒体（图片、文件）走同一套：网络类失败重试一次，内容类失败如实返回；媒体没有
 * 正文可切分，也不替发起方说措辞。
 *
 * 内容类失败（超长、风控）不重试、不补发：把证据留进日志，说一次事实，这条消息
 * 到此为止——同一段正文的后续分片多半撞同一处限制，逐片重说一遍只是刷屏。
 */
import type { Logger, ReplyTarget } from '../types.ts';
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import { renderPrompt, renderText, type Frame } from './content.ts';
import { classifyDeliveryError, noticeFor, type Channel, type ChannelFault } from './channel.ts';
import { UNSCOPED_KEY } from './outbox.ts';
import type { DeliveryOutcome, DiscardNotice, DiscardReason, Outbox } from './outbox.ts';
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
    /** 保序用的会话键；没有会话就进统一队列 */
    readonly sessionId?: string;
    /** 有效期；不填表示不过期 */
    readonly ttlMs?: number;
  }
  | {
    readonly kind: 'card';
    readonly target: ReplyTarget;
    readonly text: string;
    readonly keyboard: InlineKeyboard;
    /** 键盘不可达时改发的正文 */
    readonly fallback?: string;
    /** 保序用的会话键；没有会话就进统一队列 */
    readonly sessionId?: string;
    /** 有效期；不填表示不过期（提问卡用提问超时） */
    readonly ttlMs?: number;
  }
  | {
    readonly kind: 'media';
    readonly target: ReplyTarget;
    /** 只负责把媒体发出去，失败原样抛出 */
    readonly task: () => Promise<unknown>;
    /** 媒体一定属于某条会话：与那条会话的输出共用一条 FIFO */
    readonly sessionId: string;
    /** 队列丢弃这一项时由发起方说清哪一件没送到 */
    readonly onDiscard?: DiscardNotice;
  };

/**
 * 一次投递的结局：调用方要判的不是「有没有抛错」，而是「用户看到没有」。
 *
 * queued 表示已经交给队列、会按顺序补发，调用方不得再自己补发一条。
 * degraded 是卡片专属的事实：按钮没送到，改发的正文送到了。发起方据此决定还要不要
 * 等一个点击（等一个不存在的按钮没有意义）。
 */
export type Fate =
  | { readonly state: 'delivered'; readonly degraded?: 'keyboard' }
  | { readonly state: 'queued' }
  | { readonly state: 'undelivered'; readonly reason: ChannelFault | 'expired' };

export interface DeliveryOptions {
  readonly channel: Channel;
  /** 失败日志 */
  readonly logger?: Logger;
  /** 出站队列；所有投递都经过它 */
  readonly outbox: Outbox;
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

  /** 一次尝试：网络类失败重试一次，其余原样抛出。重试只在这一层做，队列不再重试一遍 */
  const retryOnce = async (run: () => Promise<unknown>, label: string): Promise<void> => {
    try {
      await run();
    } catch (err) {
      if (classifyDeliveryError(err) !== 'transient') throw err;
      logger?.warn(`qqterm: ${label} failed, retrying once: ${errorMessage(err)}`);
      await run();
    }
  };

  /** 发一条：正文与媒体共用同一次重试 */
  const sendFrame = (target: ReplyTarget, frame: Frame, label: string): Promise<void> =>
    retryOnce(() => channel.send(target, frame), label);

  /** 内容类失败：把「为什么还超长」的证据留进日志。卡片同样要有，它不可切分 */
  const diagnose = (fault: ChannelFault, frames: readonly Frame[], index: number, label: string): void => {
    if (fault !== 'oversize') return;
    const frame = frames[index];
    if (frame === undefined) return;
    // 剩下的片也要看：超长常常是后面某片里的一条长链接或长标签造成的
    const rest = frames.slice(index).map((piece) => piece.markdown).join('\n');
    logger?.warn(
      `qqterm: ${label} still too long after splitting `
      + `(piece ${frame.markdown.length} chars, capacity ${channel.capacity}, `
      + `remaining ${frames.length - index - 1} piece(s), `
      + `longest inline tag ${longestInlineTag(rest)}, `
      + `longest link ${longestLink(rest)})`,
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

  /**
   * 队列侧丢弃：内容类失败要告诉用户；过期与溢出只记日志（队列已记），不发提示。
   * 这条回调只在消息真的排队之后才可能触发。
   */
  const onQueuedDiscard = (target: ReplyTarget) => async (reason: DiscardReason): Promise<void> => {
    if (reason === 'expired' || reason === 'overflow') return;
    await tell(target, reason);
  };

  /** 逐片发完一段正文；失败时抛出，由队列决定补发还是丢弃 */
  const framesRun = (target: ReplyTarget, frames: readonly Frame[], label: string) => {
    let sent = 0;
    const run = async (): Promise<void> => {
      while (sent < frames.length) {
        await sendFrame(target, frames[sent]!, label);
        sent += 1;
      }
    };
    // 失败只会停在 sent 这一片：发出去的片不再重发，重试从断点继续
    return { run, failedAt: () => sent };
  };

  /** 队列结局就是端口结局：只有 sent / queued 是好结局，其余原样当「没送到」的原因 */
  const outcomeFate = (outcome: DeliveryOutcome): Fate => {
    if (outcome === 'sent') return { state: 'delivered' };
    if (outcome === 'queued') return { state: 'queued' };
    return { state: 'undelivered', reason: outcome };
  };

  /** 一段正文：一个队列项就是一条消息，重试从断点继续，不重发已送达的片 */
  const sendText = async (request: DeliveryRequest & { kind: 'text' }): Promise<Fate> => {
    const { target } = request;
    const label = labelOf(request);
    const frames = renderText(request.text, channel.capacity);
    if (frames.length === 0) return { state: 'delivered' };

    const { run, failedAt } = framesRun(target, frames, label);
    const outcome = await outbox.deliver(request.sessionId ?? UNSCOPED_KEY, label, run, {
      ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
      onDiscard: onQueuedDiscard(target),
    });
    if (outcome === 'sent' || outcome === 'queued') return outcomeFate(outcome);

    // 内容类失败（或入队前已过期）：这条消息到此为止，剩下的片不再发
    if (outcome === 'oversize' || outcome === 'blocked') {
      diagnose(outcome, frames, failedAt(), label);
      await tell(target, outcome);
    }
    return outcomeFate(outcome);
  };

  /**
   * 一张卡：与正文同一条队列，键盘不可达时在同一个队列项里改发兜底正文。
   * 卡不切分（renderPrompt 只取第一片），所以一次尝试就是一条消息。
   */
  const sendCard = async (request: DeliveryRequest & { kind: 'card' }): Promise<Fate> => {
    const { target } = request;
    const label = labelOf(request);
    const frame = renderPrompt(request.text, channel.capacity, request.keyboard)[0];
    // 空正文没有可发的东西：算送达，不进队列
    if (frame === undefined) return { state: 'delivered' };
    let degraded = false;

    const run = async (): Promise<void> => {
      try {
        await sendFrame(target, frame, label);
      } catch (err) {
        const fault = classifyDeliveryError(err);
        if (fault === 'transient') throw err;
        diagnose(fault, [frame], 0, label);
        if (request.fallback === undefined) throw err;
        // 键盘通道不可用时正文仍要有下一步（例如「发 /retry」），不能静默丢消息
        logger?.warn(`qqterm: ${label} keyboard failed, falling back to text: ${errorMessage(err)}`);
        for (const fallback of renderText(request.fallback, channel.capacity)) {
          await sendFrame(target, fallback, label);
        }
        degraded = true;
      }
    };

    const outcome = await outbox.deliver(request.sessionId ?? UNSCOPED_KEY, label, run, {
      ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
      onDiscard: onQueuedDiscard(target),
    });
    if (outcome === 'sent') return degraded ? { state: 'delivered', degraded: 'keyboard' } : { state: 'delivered' };
    return outcomeFate(outcome);
  };

  /**
   * 媒体：task 只负责把它发出去，重试、入队与结局与正文同一套。
   * 媒体没有可切分的内容，也不替发起方说措辞——内容类失败由发起方按 onDiscard 说清。
   */
  const sendMedia = async (request: DeliveryRequest & { kind: 'media' }): Promise<Fate> => {
    const label = labelOf(request);
    const outcome = await outbox.deliver(request.sessionId, label, () => retryOnce(request.task, label), {
      ...(request.onDiscard === undefined ? {} : { onDiscard: request.onDiscard }),
    });
    return outcomeFate(outcome);
  };

  return {
    deliver: async (request) => {
      if (request.kind === 'card') return sendCard(request);
      if (request.kind === 'media') return sendMedia(request);
      return sendText(request);
    },
  };
}
