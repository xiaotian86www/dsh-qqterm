export function getScopePeer(cmdCtx) {
    return { scope: 'c2c', peerId: cmdCtx.senderId };
}
/** 出站目标：命令回复只回发起者 */
export function replyTargetOf(peerId) {
    return { scope: 'c2c', targetId: peerId };
}
//# sourceMappingURL=scope.js.map