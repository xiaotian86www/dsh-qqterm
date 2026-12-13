// 投递层：切分、排队、重试、失败告知与终态都在这里；不解析平台码（分类在 platform-port），不知道会话语义。
// 内容类失败（超长/风控）不重试、不补发，说一次事实就到此为止；告知不重新入队，避免同一条链等自己。
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger } from '../types.ts';
import { renderPrompt, renderText, type Frame } from './content.ts';
import { classifyDeliveryError, noticeFor, type ChannelFault, type PlatformPort } from './platform-port.ts';
import { UNSCOPED_KEY } from './outbox.ts';
import type { DeliveryOutcome, DiscardReason, Outbox } from './outbox.ts';
import { longestInlineTag } from './chunker.ts';
import { errorMessage } from '../shared/utils.ts';
import type { DropReason, SendResult } from '../ports.ts';

export type { DropReason, SendResult } from '../ports.ts';

interface RequestBase {
  readonly sessionId?: string;
  readonly ttlMs?: number;
}

export interface TextDeliveryRequest extends RequestBase {
  readonly markdown: string;
  readonly keyboard?: InlineKeyboard;
}

export interface FileDeliveryRequest extends RequestBase {
  readonly name: string;
  /** 返回 missing 表示文件已经不在；投递层记日志后按已接手结束，不重试也不发未送达告知 */
  readonly run: () => Promise<'sent' | 'missing' | void>;
}

export interface DeliveryOptions {
  readonly chat: PlatformPort;
  readonly logger?: Logger;
  readonly outbox: Outbox;
}

export interface Delivery {
  text(request: TextDeliveryRequest): Promise<SendResult>;
  file(request: FileDeliveryRequest): Promise<SendResult>;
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

function labelOf(kind: string, sessionId?: string, name?: string): string {
  const base = name === undefined ? kind : `${kind} ${name}`;
  if (sessionId === undefined) return base;
  return `${base} ${sessionId.slice(0, 8)}`;
}

export function createDelivery(options: DeliveryOptions): Delivery {
  const { chat, logger, outbox } = options;

  const retryOnce = async <T>(run: () => Promise<T>, label: string): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      if (classifyDeliveryError(err) !== 'transient') throw err;
      logger?.warn(`qqterm: ${label} failed, retrying once: ${errorMessage(err)}`);
      return await run();
    }
  };

  const sendFrame = (frame: Frame, label: string): Promise<void> =>
    retryOnce(() => chat.send(frame), label);

  const diagnose = (fault: ChannelFault, frames: readonly Frame[], index: number, label: string): void => {
    if (fault !== 'oversize') return;
    const frame = frames[index];
    if (frame === undefined) return;
    const rest = frames.slice(index).map((piece) => piece.markdown).join('\n');
    logger?.warn(
      `qqterm: ${label} still too long after splitting `
      + `(piece ${frame.markdown.length} chars, capacity ${chat.capacity}, `
      + `remaining ${frames.length - index - 1} piece(s), `
      + `longest inline tag ${longestInlineTag(rest)}, `
      + `longest link ${longestLink(rest)})`,
    );
  };

  const tell = async (notice: string): Promise<void> => {
    try {
      await chat.send({ markdown: notice });
    } catch (err) {
      logger?.warn(`qqterm: failure notice not delivered: ${errorMessage(err)}`);
    }
  };

  const tellFault = async (fault: ChannelFault): Promise<void> => {
    const notice = noticeFor(fault);
    if (notice !== undefined) await tell(notice);
  };

  const onQueuedDiscard = async (reason: DiscardReason): Promise<void> => {
    if (reason === 'expired' || reason === 'overflow') return;
    await tellFault(reason);
  };

  const accepted = (outcome: DeliveryOutcome): SendResult =>
    outcome === 'sent' || outcome === 'queued'
      ? { accepted: true, sent: outcome === 'sent' }
      : { accepted: false, reason: outcome };

  const framesRun = (frames: readonly Frame[], label: string) => {
    let sent = 0;
    const run = async (): Promise<void> => {
      while (sent < frames.length) {
        await sendFrame(frames[sent]!, label);
        sent += 1;
      }
    };
    return { run, failedAt: () => sent };
  };

  const deliverText = async (request: TextDeliveryRequest): Promise<SendResult> => {
    const label = labelOf('text', request.sessionId);
    const frames = request.keyboard === undefined
      ? renderText(request.markdown, chat.capacity)
      : renderPrompt(request.markdown, chat.capacity, request.keyboard).slice(0, 1);
    if (frames.length === 0) return { accepted: true, sent: true };

    const { run, failedAt } = framesRun(frames, label);
    const outcome = await outbox.deliver(request.sessionId ?? UNSCOPED_KEY, label, run, {
      ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
      onDiscard: onQueuedDiscard,
    });
    if (outcome === 'sent' || outcome === 'queued') return accepted(outcome);

    if (outcome === 'oversize' || outcome === 'blocked') {
      diagnose(outcome, frames, failedAt(), label);
      await tellFault(outcome);
    }
    return accepted(outcome);
  };

  const deliverFile = async (request: FileDeliveryRequest): Promise<SendResult> => {
    const label = labelOf('media', request.sessionId, request.name);
    const notify = (reason: DiscardReason): Promise<void> => tell(mediaNotice(request.name, reason));
    let missing = false;
    const outcome = await outbox.deliver(
      request.sessionId ?? UNSCOPED_KEY,
      label,
      async () => {
        const result = await retryOnce(request.run, label);
        if (result === 'missing') {
          missing = true;
          logger?.warn(`qqterm: ${label} 文件在发送时已不存在，跳过`);
        }
      },
      {
        ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
        onDiscard: notify,
      },
    );
    // 文件在排队轮到时消失不是通道失败：投递层已经接手并结束，功能层不需要再改说法
    if (missing) return { accepted: true, sent: false };
    if (outcome === 'sent' || outcome === 'queued') return accepted(outcome);
    if (outcome !== 'unavailable') await notify(outcome);
    return accepted(outcome);
  };

  return {
    text: deliverText,
    file: deliverFile,
  };
}
