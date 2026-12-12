/**
 * 从命令上下文提取 scope + peerId
 *
 * 插件只处理后 C2C 私聊消息，peerId 恒为发送者 user openid。
 */
export function getScopePeer(cmdCtx) {
    return { scope: 'c2c', peerId: cmdCtx.message.senderId };
}
/**
 * 从命令上下文提取投递目标
 *
 * SDK 通常已把 replyTarget 注进上下文；缺失时按当前私聊补。
 * 接回冷会话时要把它写进会话记录：之后的输出照着它发回 QQ。
 */
export function replyTargetOf(cmdCtx, peerId) {
    const injected = cmdCtx.replyTarget;
    return injected ?? { scope: 'c2c', targetId: peerId };
}
//# sourceMappingURL=scope.js.map