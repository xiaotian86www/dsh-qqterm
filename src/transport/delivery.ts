/**
 * 发送层：把「一条要发的内容」变成平台上的一条或几条 markdown。
 *
 * 顺序固定：规整围栏语言与行内标签 → 按上限分片 → 逐片交给平台层。上层只声明
 * 「发给谁、要不要署名、算哪个标签」，不关心切在哪、某片失败怎么办。
 *
 * 有会话（sessionId）时：先署名，再逐片过 Outbox（同会话保序、瞬时失败入队）；
 * 没有会话（命令回复、公告）时：不署名、不入队，网络类失败重试一次后原样抛给调用方。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger, ReplyTarget } from '../types.ts';
import type { QQPlatform } from './platform.ts';
import { classifyDeliveryError, type Outbox } from './outbox.ts';
import { fitFenceLanguages, fitInlineTags, longestInlineTag, splitForLimit } from './chunker.ts';
import { errorMessage } from '../shared/utils.ts';

/**
 * 单条消息字符上限：官方未公布字数，实测 20000 字符可完整送达，取 16000 留余量。
 * 不开放配置——上限是通道事实，换部署不该换出另一种切分行为。
 */
export const TEXT_CHUNK_LIMIT = 16_000;

/** 风控拦截后的替代文案（只发一次）：只写事实，不把 Web 会话当兜底 */
const BLOCKED_NOTICE = '❌ 上一条消息被 QQ 拦截，未送达。';

/**
 * 已按上限分片仍被判超长：说明还有没摸清的限制（例如链接长度）。
 * 再猜着切只会把内容切碎，换一条说明事实的话。
 */
const TOO_LONG_NOTICE = '❌ 上一条消息超过长度上限，未送达。';

/** 最长的 http(s) 链接：平台的链接长度限制独立于整条消息长度 */
function longestLink(text: string): number {
  let longest = 0;
  for (const match of text.matchAll(/https?:\/\/\S+/g)) longest = Math.max(longest, match[0].length);
  return longest;
}

/** 网络类失败重试一次；其它错误原样抛给调用方 */
async function sendOnceWithRetry(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (classifyDeliveryError(err) !== 'transient') throw err;
    await run();
  }
}

export interface DeliveryOptions {
  /** 单条消息的字符上限（分片阈值） */
  limit: number;
  /** 会话输出的失败日志；命令回复路径可以不给 */
  logger?: Logger;
  /** 给了才入队重试；命令回复不需要 */
  outbox?: Outbox;
  /** 非当前会话的署名；不给就原样发送 */
  decorate?: (sessionId: string, body: string) => string;
}

/** 一次投递的开关：sessionId 决定署名与入队，tag 只进日志 */
export interface DeliverOptions {
  sessionId?: string;
  tag?: string;
}

export interface Delivery {
  /** 发送一条 markdown：规整标签、按上限分片、逐片交给平台层 */
  markdown(target: ReplyTarget, body: string, options?: DeliverOptions): Promise<void>;
  /** 发送一条带键盘的 markdown：不分片；失败且给了兜底时改发纯文本 */
  keyboard(target: ReplyTarget, body: string, keyboard: InlineKeyboard, fallbackBody?: string): Promise<void>;
}

export function createDelivery(platform: QQPlatform, options: DeliveryOptions): Delivery {
  const { limit, logger, outbox, decorate } = options;

  const markdown = async (
    target: ReplyTarget,
    body: string,
    deliver: DeliverOptions = {},
  ): Promise<void> => {
    if (body === '') return;
    const { sessionId, tag = 'sendMarkdown' } = deliver;
    const composed = sessionId !== undefined && decorate !== undefined
      ? decorate(sessionId, body)
      : body;
    const pieces = splitForLimit(fitInlineTags(fitFenceLanguages(composed), limit), limit);

    // 没有会话就没有可保的序、也没有可入的队：逐片发，网络类失败重试一次
    if (outbox === undefined || sessionId === undefined) {
      for (const piece of pieces) {
        await sendOnceWithRetry(() => platform.sendMarkdown(target, piece));
      }
      return;
    }

    const queue = [...pieces];
    let notified = false;
    while (queue.length > 0) {
      const part = queue.shift()!;
      const outcome = await outbox.deliver(sessionId, tag, () => platform.sendMarkdown(target, part));

      // 暂不可用：本条与后续分片一起排队，恢复后按原顺序补发
      if (outcome === 'queued') {
        for (const rest of queue) {
          outbox.enqueue(sessionId, tag, () => platform.sendMarkdown(target, rest));
        }
        return;
      }
      // 渠道判死：后续分片已经没有任何意义
      if (outcome === 'broken') return;
      if (outcome === 'sent') continue;

      // 内容类失败：已按上限分片仍被判超长，说明还有没摸清的限制，不再猜着折半
      // 重切或临时改写内容，记日志并换一条提示语。风控与超长各用自己的措辞，
      // 内容类失败只告知一次。
      let notice = BLOCKED_NOTICE;
      if (outcome === 'too-long') {
        // 这是「拆分没覆盖到的限制」，不是偶发：把与上限对不上的证据留进日志
        // （平台错误码由 Outbox 记），这一段换成提示语后停发剩余分片。
        logger?.warn(
          `qqterm: ${tag} still too long after splitting `
          + `(piece ${part.length} chars, limit ${limit}, `
          + `${queue.length} piece(s) left, longest inline tag ${longestInlineTag(part)}, `
          + `longest link ${longestLink(part)})`,
        );
        notice = TOO_LONG_NOTICE;
      }
      if (!notified) {
        notified = true;
        await outbox.deliver(sessionId, 'sendBlockedNotice', () => platform.sendMarkdown(target, notice));
      }
      // 切分假设已经失效：剩下的分片多半也会撞同一处限制，继续发只会把
      // 尾巴（链接行之类）单独甩出去，停在这里。
      if (outcome === 'too-long') return;
    }
  };

  const keyboard = async (
    target: ReplyTarget,
    body: string,
    keys: InlineKeyboard,
    fallbackBody?: string,
  ): Promise<void> => {
    try {
      await platform.sendKeyboard(target, fitInlineTags(fitFenceLanguages(body)), keys);
    } catch (err) {
      if (fallbackBody === undefined) throw err;
      // 键盘通道不可用时正文仍要有下一步（例如「发 /retry」），不能静默丢消息
      logger?.warn('qqterm: keyboard send failed, fallback to text: ' + errorMessage(err));
      await markdown(target, fallbackBody);
    }
  };

  return { markdown, keyboard };
}
