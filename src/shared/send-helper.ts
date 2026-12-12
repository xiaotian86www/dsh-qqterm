/**
 * 分块发送 markdown 工具
 *
 * 命令回复统一走这里：切分、入队与失败处理实现在 transport/，与出站文本同一条
 * 路径。发送端口在装配时注册一次（bootstrap），命令不再从 SDK 上下文另建一份：
 * 否则命令回复绕过队列，断线期间直接丢掉。
 *
 * 默认有效期与被动回复窗口同源（30 分钟）：过了窗口，这条回执也回不出去了。
 * 排队 / 插话这类「只在当下有意义」的回执由调用方传更短的有效期。
 */
import { REPLY_WINDOW_MS } from '../transport/reply-store.ts';
import type { SendText } from '../transport/send.ts';

let installed: SendText | undefined;

/** 排队 / 插话回执的有效期：只在这条消息还是「刚发生的事」时有意义 */
export const RECEIPT_TTL_MS = 2 * 60 * 1000;

/** 装配时注册发送端口；命令表在之后才构造，命令拿到的一定是同一条发送路径 */
export function installSendText(send: SendText): void {
  installed = send;
}

/**
 * 分块发送 markdown（长内容自动切分）；没有会话归属，进统一队列
 */
export async function sendMarkdownChunked(
  content: string,
  ttlMs: number = REPLY_WINDOW_MS,
): Promise<void> {
  if (installed === undefined) throw new Error('sendMarkdownChunked used before installSendText');
  await installed(content, ttlMs);
}
