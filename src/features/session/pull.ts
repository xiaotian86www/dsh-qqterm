/**
 * /pull 的回放判定：纯计算，不缓存、不落盘。
 *
 * 待办只认 QQ 通道的 pending 队列：队列里挂着的审批 / 问题才算等待，与 /status 同源；
 * 会话日志只提供最近消息。冷会话不读待办。
 */
import type { MessageContentBlock } from '../events.ts';

export interface PullEventLike {
  seq: number;
  type: string;
  data?: unknown;
}

export interface PullSnapshot {
  events: readonly PullEventLike[];
  /** QQ 当前挂着的待审批 */
  awaitingApproval: boolean;
  /** QQ 当前挂着的待答问题 */
  awaitingQuestion: boolean;
}

export type PullUnit =
  | { kind: 'approval' }
  | { kind: 'question' }
  | { kind: 'message'; content: MessageContentBlock[] };

type Data = Record<string, unknown>;

function dataOf(event: PullEventLike): Data {
  const data = event.data;
  return data !== null && typeof data === 'object' && !Array.isArray(data)
    ? (data as Data)
    : {};
}

function renderable(content: readonly MessageContentBlock[]): boolean {
  return content.some((block) => {
    if (block.type === 'image') return block.offloaded !== true;
    return block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '';
  });
}

function recentMessages(events: readonly PullEventLike[], limit: number): PullUnit[] {
  const units: PullUnit[] = [];
  if (limit <= 0) return units;
  for (let i = events.length - 1; i >= 0 && units.length < limit; i -= 1) {
    if (events[i]!.type !== 'assistant/message') continue;
    const message = dataOf(events[i]!).message;
    if (message === null || typeof message !== 'object') continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    const blocks = content as MessageContentBlock[];
    if (!renderable(blocks)) continue;
    units.push({ kind: 'message', content: blocks });
  }
  return units;
}

/**
 * 按时间从早到晚挑出最多 limit 个单元：通道挂着的待办审批 / 提问算最新一条，
 * 其余名额由新到旧补消息。
 */
export function pickPullUnits(snapshot: PullSnapshot, limit = 1): PullUnit[] {
  const count = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
  const newestFirst: PullUnit[] = [];
  if (snapshot.awaitingApproval) newestFirst.push({ kind: 'approval' });
  else if (snapshot.awaitingQuestion) newestFirst.push({ kind: 'question' });
  if (newestFirst.length < count) {
    newestFirst.push(...recentMessages(snapshot.events, count - newestFirst.length));
  }
  return newestFirst.reverse();
}
