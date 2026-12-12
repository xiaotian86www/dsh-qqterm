/**
 * 分块发送 markdown 工具
 *
 * 命令回复统一走这里：切分与「网络类失败重试一次」实现在 transport/send.ts，
 * 与出站文本是同一条路径（命令拿不到发送端口，只有 SDK 注入的 bot 与 replyTarget）。
 */
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { createTextSender, type QQBotSender } from '../transport/send.ts';

/**
 * 分块发送 markdown（长内容自动切分）
 */
export async function sendMarkdownChunked(
  cmdCtx: SlashCommandHandlerContext,
  content: string,
): Promise<void> {
  const bot = (cmdCtx as unknown as Record<string, unknown>).bot as QQBotSender;
  // SDK 的 replyTarget 只用来取「发给谁」：唯一绑定用户就是命令发起人
  const replyTarget = (cmdCtx as unknown as { replyTarget?: { targetId?: string } }).replyTarget;
  await createTextSender(bot, { peer: replyTarget?.targetId ?? '' })(content);
}
