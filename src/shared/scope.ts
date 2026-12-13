/**
 * scope 提取工具
 *
 * 插件只处理后 C2C 私聊消息，peerId 恒为发送者 user openid；出站目标同源。
 */
import type { ReplyTarget } from '../types.ts';
import type { CommandContext } from '../commands/types.ts';

export function getScopePeer(cmdCtx: CommandContext): { scope: 'c2c'; peerId: string } {
  return { scope: 'c2c', peerId: cmdCtx.senderId };
}

/** 出站目标：命令回复只回发起者 */
export function replyTargetOf(peerId: string): ReplyTarget {
  return { scope: 'c2c', targetId: peerId };
}
