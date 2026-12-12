// 传输层：把已成形的话交给队列，并决定没送到之后怎么办；容量、分类与措辞都来自 channel，这一层不解析平台码、不改一个字。
// 重试只在这一层做，队列不再重试一遍；内容类失败（超长/风控）不重试、不补发，说一次事实就到此为止。
import type { Logger, ReplyTarget } from '../types.ts';
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import { renderPrompt, renderText, type Frame } from './content.ts';
import { classifyDeliveryError, noticeFor, type Channel, type ChannelFault } from './channel.ts';
import { UNSCOPED_KEY } from './outbox.ts';
import type { DeliveryOutcome, DiscardNotice, DiscardReason, Outbox } from './outbox.ts';
import { longestInlineTag } from './chunker.ts';
import { errorMessage } from '../shared/utils.ts';

export type DeliveryRequest =
  | {
    readonly kind: 'text';
    readonly target: ReplyTarget;
    readonly text: string;
    readonly sessionId?: string;
    readonly ttlMs?: number;
  }
  | {
    readonly kind: 'card';
    readonly target: ReplyTarget;
    readonly text: string;
    readonly keyboard: InlineKeyboard;
    readonly fallback?: string;
    readonly sessionId?: string;
    readonly ttlMs?: number;
  }
  | {
    readonly kind: 'task';
    readonly target: ReplyTarget;
    readonly label: string;
    readonly task: () => Promise<unknown>;
    readonly sessionId?: string;
    readonly onDiscard?: DiscardNotice;
  };

// queued 表示已交给队列，调用方不得再自己补发；degraded 表示卡片键盘没送到、兜底正文到了。
export type Fate =
  | { readonly state: 'delivered'; readonly degraded?: 'keyboard' }
  | { readonly state: 'queued' }
  | { readonly state: 'undelivered'; readonly reason: ChannelFault | 'expired' };

export interface DeliveryOptions {
  readonly channel: Channel;
  readonly logger?: Logger;
  readonly outbox: Outbox;
}

export interface Delivery {
  deliver(request: DeliveryRequest): Promise<Fate>;
}

function longestLink(text: string): number {
  let longest = 0;
  for (const match of text.matchAll(/https?:\/\/\S+/g)) longest = Math.max(longest, match[0].length);
  return longest;
}

function labelOf(request: DeliveryRequest): string {
  const name = request.kind === 'task' ? request.label : request.kind;
  if (request.sessionId === undefined) return name;
  return `${name} ${request.sessionId.slice(0, 8)}`;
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

  const tell = async (target: ReplyTarget, fault: ChannelFault): Promise<void> => {
    const notice = noticeFor(fault);
    if (notice === undefined) return;
    try {
      await channel.send(target, { markdown: notice });
    } catch (err) {
      logger?.warn(`qqterm: failure notice not delivered: ${errorMessage(err)}`);
    }
  };

  const onQueuedDiscard = (target: ReplyTarget) => async (reason: DiscardReason): Promise<void> => {
    if (reason === 'expired' || reason === 'overflow') return;
    await tell(target, reason);
  };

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

  const outcomeFate = (outcome: DeliveryOutcome): Fate => {
    if (outcome === 'sent') return { state: 'delivered' };
    if (outcome === 'queued') return { state: 'queued' };
    return { state: 'undelivered', reason: outcome };
  };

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

    if (outcome === 'oversize' || outcome === 'blocked') {
      diagnose(outcome, frames, failedAt(), label);
      await tell(target, outcome);
    }
    return outcomeFate(outcome);
  };

  const sendCard = async (request: DeliveryRequest & { kind: 'card' }): Promise<Fate> => {
    const { target } = request;
    const label = labelOf(request);
    const frame = renderPrompt(request.text, channel.capacity, request.keyboard)[0];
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

  const sendTask = async (request: DeliveryRequest & { kind: 'task' }): Promise<Fate> => {
    const label = labelOf(request);
    const outcome = await outbox.deliver(
      request.sessionId ?? UNSCOPED_KEY,
      label,
      () => retryOnce(request.task, label),
      {
        ...(request.onDiscard === undefined ? {} : { onDiscard: request.onDiscard }),
      },
    );
    return outcomeFate(outcome);
  };

  return {
    deliver: async (request) => {
      if (request.kind === 'card') return sendCard(request);
      if (request.kind === 'task') return sendTask(request);
      return sendText(request);
    },
  };
}
