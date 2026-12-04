/**
 * /pull 的判定：从会话日志里挑出「最近一次真正到达过 QQ 的内容」。
 *
 * 只做纯计算、不做 IO：日志由宿主的 sessionQuery 读出（克隆、经回放校验），
 * 这里不缓存、不落盘，每次回放都重新推导。判定顺序就是用户此刻在等的东西：
 *   1. 仍在等审批：本轮没有结束，且有 approval/asked 没等到 approval/decided；
 *   2. 仍在等回答：本轮没有结束，且宿主问答题投影里还有 open 的问题；
 *   3. 最近一条 assistant 文本 / 图片消息，连同它所在轮次声明的交付文件。
 *
 * 「本轮没有结束」只在会话 live 时才算数：冷会话的日志在读出时会被宿主补齐
 * 崩溃尾巴（turn 视为已关闭），读到的一半审批本来也点不了，按「没有待办」处理。
 */
import type { MessageContentBlock, PresentedFileRef } from '../transport/events.ts';

/** 日志事件的最小子集（宿主 SessionEvent） */
export interface PullEventLike {
  seq: number;
  type: string;
  data?: unknown;
}

/** 宿主问答题投影里仍在等的一项 */
export interface PullQuestionLike {
  callId: string;
  questions: readonly unknown[];
}

/** 一次回放需要的全部事实 */
export interface PullSnapshot {
  events: readonly PullEventLike[];
  /** 读日志时该会话在本进程是否 live */
  live: boolean;
  /** 宿主投影里仍在等的问题（冷会话不读） */
  questions: readonly PullQuestionLike[];
}

/** 要回放的东西 */
export type PullUnit =
  | { kind: 'approval' }
  | { kind: 'question' }
  | { kind: 'message'; content: MessageContentBlock[]; files: PresentedFileRef[] };

type Data = Record<string, unknown>;

function dataOf(event: PullEventLike): Data {
  const data = event.data;
  return data !== null && typeof data === 'object' && !Array.isArray(data)
    ? (data as Data)
    : {};
}

function turnOf(data: Data): number | undefined {
  const turn = data.turn;
  return typeof turn === 'number' ? turn : undefined;
}

/** 同一轮次的 turn/start 是否还没等到 turn/end（只看最后一轮） */
function openTurnStart(events: readonly PullEventLike[]): number | undefined {
  let start = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]!.type === 'turn/start') {
      start = i;
      break;
    }
  }
  if (start < 0) return undefined;
  const turn = turnOf(dataOf(events[start]!));
  for (let i = events.length - 1; i > start; i -= 1) {
    if (events[i]!.type !== 'turn/end') continue;
    const endTurn = turnOf(dataOf(events[i]!));
    // 缺 turn 字段时按同一条链处理：有 end 就算关
    if (turn === undefined || endTurn === undefined || endTurn === turn) return undefined;
  }
  return start;
}

/** 本轮还有没有没被决定的审批 */
function hasPendingApproval(events: readonly PullEventLike[], start: number): boolean {
  const waiting = new Set<string>();
  for (let i = start + 1; i < events.length; i += 1) {
    const type = events[i]!.type;
    if (type !== 'approval/asked' && type !== 'approval/decided') continue;
    const id = dataOf(events[i]!).id;
    if (id === undefined || id === null) continue;
    if (type === 'approval/asked') waiting.add(String(id));
    else waiting.delete(String(id));
  }
  return waiting.size > 0;
}

/** 消息块里有没有可投递的东西（空文本块不算） */
function renderable(content: readonly MessageContentBlock[]): boolean {
  return content.some((block) => {
    if (block.type === 'image') return block.offloaded !== true;
    return block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '';
  });
}

/** 一条 assistant 消息所在轮次里声明的交付文件（遇到轮次边界就停） */
function filesAfter(events: readonly PullEventLike[], index: number): PresentedFileRef[] {
  const files: PresentedFileRef[] = [];
  for (let i = index + 1; i < events.length; i += 1) {
    const type = events[i]!.type;
    if (type === 'turn/start' || type === 'turn/end') break;
    if (type !== 'deliverables/presented') continue;
    const list = dataOf(events[i]!).files;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item === null || typeof item !== 'object') continue;
      const file = item as { path?: unknown; description?: unknown };
      if (typeof file.path !== 'string' || file.path === '') continue;
      files.push({
        path: file.path,
        ...(typeof file.description === 'string' ? { description: file.description } : {}),
      });
    }
  }
  return files;
}

/**
 * 从新往旧收集最近的 assistant 消息，交付文件按路径去重：先挂在较新的消息上
 * （回放时一个文件只发一次），同一轮里的重复声明不再重复投递。
 */
function recentMessages(events: readonly PullEventLike[], limit: number): PullUnit[] {
  const units: PullUnit[] = [];
  if (limit <= 0) return units;
  const seenFiles = new Set<string>();
  for (let i = events.length - 1; i >= 0 && units.length < limit; i -= 1) {
    if (events[i]!.type !== 'assistant/message') continue;
    const message = dataOf(events[i]!).message;
    if (message === null || typeof message !== 'object') continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    const blocks = content as MessageContentBlock[];
    if (!renderable(blocks)) continue;
    const files = filesAfter(events, i).filter((file) => {
      if (seenFiles.has(file.path)) return false;
      seenFiles.add(file.path);
      return true;
    });
    units.push({ kind: 'message', content: blocks, files });
  }
  return units;
}

/**
 * 挑出这次要回放的单元，按时间从早到晚，最多 `limit` 条；没有可回放的内容时
 * 返回空数组。
 *
 * 审批与回答只在 live 且本轮未结束时才算「还在等」，算最新一条；剩下的名额
 * 从消息里由新往旧补齐。
 */
export function pickPullUnits(snapshot: PullSnapshot, limit = 1): PullUnit[] {
  const count = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
  const newestFirst: PullUnit[] = [];
  if (snapshot.live) {
    const open = openTurnStart(snapshot.events);
    if (open !== undefined) {
      if (hasPendingApproval(snapshot.events, open)) newestFirst.push({ kind: 'approval' });
      else if (snapshot.questions.length > 0) newestFirst.push({ kind: 'question' });
    }
  }
  if (newestFirst.length < count) {
    newestFirst.push(...recentMessages(snapshot.events, count - newestFirst.length));
  }
  return newestFirst.reverse();
}
