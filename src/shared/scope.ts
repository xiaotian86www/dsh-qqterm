/**
 * scope 提取工具
 *
 * 从 SDK 命令上下文中提取 scope + peerId，以及出站投递目标。
 */
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import type { ReplyTarget } from '../types.ts';

/**
 * 从命令上下文提取 scope + peerId
 *
 * 插件只处理后 C2C 私聊消息，peerId 恒为发送者 user openid。
 */
export function getScopePeer(cmdCtx: SlashCommandHandlerContext): { scope: 'c2c'; peerId: string } {
  return { scope: 'c2c', peerId: cmdCtx.message.senderId };
}

/**
 * 从命令上下文提取投递目标
 *
 * SDK 通常已把 replyTarget 注进上下文；缺失时按当前私聊补。
 * 接回冷会话时要把它写进会话记录：之后的输出照着它发回 QQ。
 */
export function replyTargetOf(cmdCtx: SlashCommandHandlerContext, peerId: string): ReplyTarget {
  const injected = (cmdCtx as unknown as { replyTarget?: ReplyTarget }).replyTarget;
  return injected ?? { scope: 'c2c', targetId: peerId };
}
