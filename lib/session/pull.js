function dataOf(event) {
    const data = event.data;
    return data !== null && typeof data === 'object' && !Array.isArray(data)
        ? data
        : {};
}
function turnOf(data) {
    const turn = data.turn;
    return typeof turn === 'number' ? turn : undefined;
}
/** 同一轮次的 turn/start 是否还没等到 turn/end（只看最后一轮） */
function openTurnStart(events) {
    let start = -1;
    for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i].type === 'turn/start') {
            start = i;
            break;
        }
    }
    if (start < 0)
        return undefined;
    const turn = turnOf(dataOf(events[start]));
    for (let i = events.length - 1; i > start; i -= 1) {
        if (events[i].type !== 'turn/end')
            continue;
        const endTurn = turnOf(dataOf(events[i]));
        // 缺 turn 字段时按同一条链处理：有 end 就算关
        if (turn === undefined || endTurn === undefined || endTurn === turn)
            return undefined;
    }
    return start;
}
/** 本轮还有没有没被决定的审批 */
function hasPendingApproval(events, start) {
    const waiting = new Set();
    for (let i = start + 1; i < events.length; i += 1) {
        const type = events[i].type;
        if (type !== 'approval/asked' && type !== 'approval/decided')
            continue;
        const id = dataOf(events[i]).id;
        if (id === undefined || id === null)
            continue;
        if (type === 'approval/asked')
            waiting.add(String(id));
        else
            waiting.delete(String(id));
    }
    return waiting.size > 0;
}
/** 消息块里有没有可投递的东西（空文本块不算） */
function renderable(content) {
    return content.some((block) => {
        if (block.type === 'image')
            return block.offloaded !== true;
        return block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '';
    });
}
/** 一条 assistant 消息所在轮次里声明的交付文件（遇到轮次边界就停） */
function filesAfter(events, index) {
    const files = [];
    for (let i = index + 1; i < events.length; i += 1) {
        const type = events[i].type;
        if (type === 'turn/start' || type === 'turn/end')
            break;
        if (type !== 'deliverables/presented')
            continue;
        const list = dataOf(events[i]).files;
        if (!Array.isArray(list))
            continue;
        for (const item of list) {
            if (item === null || typeof item !== 'object')
                continue;
            const file = item;
            if (typeof file.path !== 'string' || file.path === '')
                continue;
            files.push({
                path: file.path,
                ...(typeof file.description === 'string' ? { description: file.description } : {}),
            });
        }
    }
    return files;
}
/** 最近一条可投递的 assistant 消息：从新往旧找第一条有文本或图片的 */
function latestMessage(events) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i].type !== 'assistant/message')
            continue;
        const message = dataOf(events[i]).message;
        if (message === null || typeof message !== 'object')
            continue;
        const content = message.content;
        if (!Array.isArray(content))
            continue;
        const blocks = content;
        if (!renderable(blocks))
            continue;
        return { kind: 'message', content: blocks, files: filesAfter(events, i) };
    }
    return undefined;
}
/**
 * 挑出这次要回放的单元；没有可回放的内容时返回 undefined。
 *
 * 审批与回答只在 live 且本轮未结束时才算「还在等」；否则继续往下找消息。
 */
export function pickPullUnit(snapshot) {
    if (snapshot.live) {
        const open = openTurnStart(snapshot.events);
        if (open !== undefined) {
            if (hasPendingApproval(snapshot.events, open))
                return { kind: 'approval' };
            if (snapshot.questions.length > 0)
                return { kind: 'question' };
        }
    }
    return latestMessage(snapshot.events);
}
//# sourceMappingURL=pull.js.map