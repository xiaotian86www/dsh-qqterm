/**
 * 待答问题截获中间件 — 在中间件链中截获 ask_user_question 的答案
 *
 * 必须放在 concurrencyGuard 之前：答案消息需绕过并发守卫的 merge 缓冲，
 * 否则会被排队而无法到达 answer，导致「turn 等答案 ↔ 答案被缓冲」死锁。
 * 判「是不是答案」属于功能层，这里只把消息交给端口。
 */
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';

/** 返回 true 表示这条消息被当成答案消费掉了 */
export type AnswerInbound = (senderId: string, text: string) => boolean;

export function questionAnswer(submitText: AnswerInbound) {
  return async (ctx: MiddlewareContext, next: () => Promise<void>): Promise<void> => {
    // 链路前面已由 accessPolicy 拦掉非私聊消息，这里 scope 恒为 c2c
    if (submitText(ctx.message.senderId, ctx.message.content)) {
      // 答案消息被截获（不再走到 bot.on('message')）；回复凭证已由链路上的
      // replyRecorder 登记过，这里不再单独补录。
      ctx.stop('question-answer');
      return;
    }
    await next();
  };
}
