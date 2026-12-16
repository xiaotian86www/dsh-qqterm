// 投递层：切分、排队、重试、失败告知与终态都在这里；不解析平台码（分类在 platform-port），不知道会话语义。
// 内容类失败（超长/风控）不重试、不补发，说一次事实就到此为止；告知不重新入队，避免同一条链等自己。
import type { Logger } from '../types.ts';
import { renderPrompt, renderText, type Frame, type Keyboard } from './content.ts';
import type { ChannelFault, PlatformPort } from './platform-port.ts';
import type { DeliveryOutcome, DiscardReason, Outbox } from './outbox.ts';
import { longestInlineTag } from './chunker.ts';
import { errorMessage } from '../features/shared/utils.ts';
import type { DropReason } from '../features/ports.ts';

export type { DropReason } from '../features/ports.ts';

interface RequestBase {
  readonly ttlMs?: number;
}

export interface TextDeliveryRequest extends RequestBase {
  readonly markdown: string;
  readonly keyboard?: Keyboard;
  /** 已入队的内容后来被队列丢弃时补一次终态通知（提问卡片靠它结算） */
  readonly onDiscard?: (reason: DiscardReason) => void;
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
  /** undefined 表示已接手（已发、已排队或按规则静默结束）；否则是被丢弃的原因 */
  text(request: TextDeliveryRequest): Promise<DropReason | undefined>;
  file(request: FileDeliveryRequest): Promise<DropReason | undefined>;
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

function labelOf(kind: string, name?: string): string {
  return name === undefined ? kind : `${kind} ${name}`;
}

export function createDelivery(options: DeliveryOptions): Delivery {
  const { chat, logger, outbox } = options;

  const retryOnce = async <T>(run: () => Promise<T>, label: string): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      if (chat.classify(err) !== 'transient') throw err;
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
    const notice = chat.noticeFor(fault);
    if (notice !== undefined) await tell(notice);
  };

  const onQueuedDiscard = async (reason: DiscardReason): Promise<void> => {
    if (reason === 'expired' || reason === 'overflow') return;
    await tellFault(reason);
  };

  const dropped = (outcome: DeliveryOutcome): DropReason | undefined =>
    outcome === 'sent' || outcome === 'queued' ? undefined : outcome;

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

  const deliverText = async (request: TextDeliveryRequest): Promise<DropReason | undefined> => {
    const label = labelOf('text');
    const frames = request.keyboard === undefined
      ? renderText(request.markdown, chat.capacity)
      : renderPrompt(request.markdown, chat.capacity, request.keyboard).slice(0, 1);
    if (frames.length === 0) return undefined;

    const { run, failedAt } = framesRun(frames, label);
    const outcome = await outbox.deliver(label, run, {
      ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
      onDiscard: async (reason) => {
        await onQueuedDiscard(reason);
        request.onDiscard?.(reason);
      },
    });
    if (outcome === 'sent' || outcome === 'queued') return dropped(outcome);

    if (outcome === 'oversize' || outcome === 'blocked') {
      diagnose(outcome, frames, failedAt(), label);
      await tellFault(outcome);
    }
    return dropped(outcome);
  };

  const deliverFile = async (request: FileDeliveryRequest): Promise<DropReason | undefined> => {
    const label = labelOf('media', request.name);
    const notify = (reason: DiscardReason): Promise<void> => tell(mediaNotice(request.name, reason));
    let missing = false;
    const outcome = await outbox.deliver(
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
    // 文件在排队轮到时消失不是通道失败：投递层已经接手并结束
    if (missing) return undefined;
    if (outcome === 'sent' || outcome === 'queued') return dropped(outcome);
    // 立即过期与队列内丢弃已由 onDiscard 告知；这里只补直接失败
    if (outcome !== 'unavailable' && outcome !== 'expired') await notify(outcome);
    return dropped(outcome);
  };

  return {
    text: deliverText,
    file: deliverFile,
  };
}
