// 投递层：切分、排队、重试、失败告知与终态都在这里；不解析平台码（分类在 channel），不知道会话语义。
// 内容类失败（超长/风控）不重试、不补发，说一次事实就到此为止；告知不重新入队，避免同一条链等自己。
import type { Logger, ReplyTarget } from '../types.ts';
import { renderPrompt, renderText, type Frame } from './content.ts';
import { classifyDeliveryError, noticeFor, type Channel, type ChannelFault } from './channel.ts';
import { UNSCOPED_KEY } from './outbox.ts';
import type { DeliveryOutcome, DiscardReason, Outbox } from './outbox.ts';
import { longestInlineTag } from './chunker.ts';
import { errorMessage } from '../shared/utils.ts';
import type { Content, Origin } from './send.ts';

export type DropReason = DiscardReason;

/** 终态只回答两件事：还有没有机会送到；没机会时是为什么。 */
export type SendResult =
  | { readonly accepted: true; readonly sent: boolean }
  | { readonly accepted: false; readonly reason: DropReason };

export interface DeliveryRequest {
  readonly target: ReplyTarget;
  readonly content: Content;
  readonly origin?: Origin;
  readonly ttlMs?: number;
}

export interface DeliveryOptions {
  readonly channel: Channel;
  readonly logger?: Logger;
  readonly outbox: Outbox;
}

export interface Delivery {
  deliver(request: DeliveryRequest): Promise<SendResult>;
}

/** 丢弃原因的用户说法：只说没送达，不给下一步建议 */
const DROP_TEXT: Record<DropReason, string> = {
  blocked: '被 QQ 拦截',
  oversize: '超过平台上限',
  transient: '网络中断',
  unavailable: '通道不可用',
  expired: '等待期间已过期',
  overflow: '积压过多被丢弃',
};

export function dropText(reason: DropReason): string {
  return DROP_TEXT[reason];
}

export function mediaNotice(name: string, reason: DropReason): string {
  return `❌ ${name} 未送达（${dropText(reason)}）。`;
}

function longestLink(text: string): number {
  let longest = 0;
  for (const match of text.matchAll(/https?:\/\/\S+/g)) longest = Math.max(longest, match[0].length);
  return longest;
}

function labelOf(request: DeliveryRequest): string {
  const { content, origin } = request;
  const name = content.kind === 'media' || content.kind === 'action'
    ? `${content.kind} ${content.name}`
    : content.kind;
  if (origin === undefined) return name;
  return `${name} ${origin.key.slice(0, 8)}`;
}

export function createDelivery(options: DeliveryOptions): Delivery {
  const { channel, logger, outbox } = options;

  const retryOnce = async (run: () => Promise<unknown>, label: string): Promise<void> => {
    try {
      await run();
    } catch (err) {
      if (classifyDeliveryError(err) !== 'transient') throw err;
      logger?.warn(`qqterm: ${label} failed, retrying once: ${errorMessage(err)}`);
      await run();
    }
  };

  const sendFrame = (target: ReplyTarget, frame: Frame, label: string): Promise<void> =>
    retryOnce(() => channel.send(target, frame), label);

  const diagnose = (fault: ChannelFault, frames: readonly Frame[], index: number, label: string): void => {
    if (fault !== 'oversize') return;
    const frame = frames[index];
    if (frame === undefined) return;
    const rest = frames.slice(index).map((piece) => piece.markdown).join('\n');
    logger?.warn(
      `qqterm: ${label} still too long after splitting `
      + `(piece ${frame.markdown.length} chars, capacity ${channel.capacity}, `
      + `remaining ${frames.length - index - 1} piece(s), `
      + `longest inline tag ${longestInlineTag(rest)}, `
      + `longest link ${longestLink(rest)})`,
    );
  };

  const tell = async (target: ReplyTarget, notice: string): Promise<void> => {
    try {
      await channel.send(target, { markdown: notice });
    } catch (err) {
      logger?.warn(`qqterm: failure notice not delivered: ${errorMessage(err)}`);
    }
  };

  const tellFault = async (target: ReplyTarget, fault: ChannelFault): Promise<void> => {
    const notice = noticeFor(fault);
    if (notice !== undefined) await tell(target, notice);
  };

  const onQueuedDiscard = (target: ReplyTarget) => async (reason: DiscardReason): Promise<void> => {
    if (reason === 'expired' || reason === 'overflow') return;
    await tellFault(target, reason);
  };

  const accepted = (outcome: DeliveryOutcome): SendResult =>
    outcome === 'sent' || outcome === 'queued'
      ? { accepted: true, sent: outcome === 'sent' }
      : { accepted: false, reason: outcome };

  const framesRun = (target: ReplyTarget, frames: readonly Frame[], label: string) => {
    let sent = 0;
    const run = async (): Promise<void> => {
      while (sent < frames.length) {
        await sendFrame(target, frames[sent]!, label);
        sent += 1;
      }
    };
    return { run, failedAt: () => sent };
  };

  const deliverText = async (request: DeliveryRequest & { content: { kind: 'text' } }): Promise<SendResult> => {
    const { target, content } = request;
    const label = labelOf(request);
    const frames = renderText(content.markdown, channel.capacity);
    if (frames.length === 0) return { accepted: true, sent: true };

    const { run, failedAt } = framesRun(target, frames, label);
    const outcome = await outbox.deliver(request.origin?.key ?? UNSCOPED_KEY, label, run, {
      ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
      onDiscard: onQueuedDiscard(target),
    });
    if (outcome === 'sent' || outcome === 'queued') return accepted(outcome);

    if (outcome === 'oversize' || outcome === 'blocked') {
      diagnose(outcome, frames, failedAt(), label);
      await tellFault(target, outcome);
    }
    return accepted(outcome);
  };

  const deliverCard = async (request: DeliveryRequest & { content: { kind: 'card' } }): Promise<SendResult> => {
    const { target, content } = request;
    const label = labelOf(request);
    const frame = renderPrompt(content.markdown, channel.capacity, content.keyboard)[0];
    if (frame === undefined) return { accepted: true, sent: true };

    const run = async (): Promise<void> => {
      try {
        await sendFrame(target, frame, label);
      } catch (err) {
        const fault = classifyDeliveryError(err);
        if (fault === 'transient') throw err;
        diagnose(fault, [frame], 0, label);
        if (content.fallback === undefined) throw err;
        logger?.warn(`qqterm: ${label} keyboard failed, falling back to text: ${errorMessage(err)}`);
        for (const fallback of renderText(content.fallback, channel.capacity)) {
          await sendFrame(target, fallback, label);
        }
      }
    };

    const outcome = await outbox.deliver(request.origin?.key ?? UNSCOPED_KEY, label, run, {
      ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
      onDiscard: onQueuedDiscard(target),
    });
    return accepted(outcome);
  };

  const deliverMedia = async (request: DeliveryRequest & { content: { kind: 'media' } }): Promise<SendResult> => {
    const { target, content } = request;
    const label = labelOf(request);
    const notify = (reason: DiscardReason): Promise<void> => tell(target, mediaNotice(content.name, reason));
    const outcome = await outbox.deliver(
      request.origin?.key ?? UNSCOPED_KEY,
      label,
      () => retryOnce(content.run, label),
      {
        ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
        onDiscard: notify,
      },
    );
    if (outcome === 'sent' || outcome === 'queued') return accepted(outcome);
    if (outcome !== 'unavailable') await notify(outcome);
    return accepted(outcome);
  };

  const deliverAction = async (request: DeliveryRequest & { content: { kind: 'action' } }): Promise<SendResult> => {
    const label = labelOf(request);
    const outcome = await outbox.deliver(
      request.origin?.key ?? UNSCOPED_KEY,
      label,
      () => retryOnce(request.content.run, label),
      { ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }) },
    );
    return accepted(outcome);
  };

  return {
    deliver: async (request) => {
      switch (request.content.kind) {
        case 'card': return deliverCard(request as DeliveryRequest & { content: { kind: 'card' } });
        case 'media': return deliverMedia(request as DeliveryRequest & { content: { kind: 'media' } });
        case 'action': return deliverAction(request as DeliveryRequest & { content: { kind: 'action' } });
        default: return deliverText(request as DeliveryRequest & { content: { kind: 'text' } });
      }
    },
  };
}
