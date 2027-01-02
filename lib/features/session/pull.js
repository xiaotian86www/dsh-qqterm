function renderable(content) {
    return content.some((block) => {
        if (block.type === 'image')
            return block.offloaded !== true;
        return block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '';
    });
}
function recentMessages(events, limit) {
    const units = [];
    if (limit <= 0)
        return units;
    for (let i = events.length - 1; i >= 0 && units.length < limit; i -= 1) {
        const event = events[i];
        if (event.kind !== 'assistant-message')
            continue;
        const blocks = event.content;
        if (!renderable(blocks))
            continue;
        units.push({ kind: 'message', content: blocks });
    }
    return units;
}
/**
 * 按时间从早到晚挑出最多 limit 个单元：通道挂着的待办审批 / 提问算最新一条，
 * 其余名额由新到旧补消息。
 */
export function pickPullUnits(snapshot, limit = 1) {
    const count = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
    const newestFirst = [];
    if (snapshot.awaitingApproval)
        newestFirst.push({ kind: 'approval' });
    else if (snapshot.awaitingQuestion)
        newestFirst.push({ kind: 'question' });
    if (newestFirst.length < count) {
        newestFirst.push(...recentMessages(snapshot.events, count - newestFirst.length));
    }
    return newestFirst.reverse();
}
//# sourceMappingURL=pull.js.map