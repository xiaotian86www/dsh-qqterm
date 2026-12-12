/** 命令回复的分块发送入口：切分、入队与失败处理走 transport 同一条发送路径。 */
import { REPLY_WINDOW_MS } from '../transport/reply-store.ts';
import type { SendText } from '../transport/send.ts';

let installed: SendText | undefined;

export const RECEIPT_TTL_MS = 2 * 60 * 1000;

export function installSendText(send: SendText): void {
  installed = send;
}


export async function sendMarkdownChunked(
  content: string,
  ttlMs: number = REPLY_WINDOW_MS,
): Promise<void> {
  if (installed === undefined) throw new Error('sendMarkdownChunked used before installSendText');
  await installed(content, ttlMs);
}
