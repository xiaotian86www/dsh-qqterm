/** 被动回复凭证的持久化端口：平台层只关心哪些 id 还能用、用量多少。 */
import type { ReplyTarget } from '../types.ts';

/** 一条仍可能被平台接受的消息凭证。 */
export interface StoredReplyId {
  id: string;
  at: number;
  used: number;
}

export interface ReplyPersistence {
  /** 登记一条消息凭证；同一 id 只记首次出现的时间。 */
  rememberMessage(target: ReplyTarget, id: string, at: number): void;
  /** 该目标在 since 之后登记的消息凭证，按时间升序。 */
  liveMessages(target: ReplyTarget, since: number): StoredReplyId[];
  /** 记一次使用并返回最新用量（跨写者取最大后加一）。 */
  incrementUsed(target: ReplyTarget, id: string): number;
  forgetTarget(target: ReplyTarget): void;
  /** 把尚未落盘的变更立即写下。 */
  flush(): void;
}