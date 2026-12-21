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
function renderable(content) {
    return content.some((block) => {
        if (block.type === 'image')
            return block.offloaded !== true;
        return block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '';
    });
}
/** 消息之后、同一轮次内的交付文件声明（遇轮次边界即停） */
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
/**
 * 从新到旧收集 assistant 消息；交付文件按路径去重并挂在较新的消息上，
 * 保证一次回放里每个文件只发一次。
 */
function recentMessages(events, limit) {
    const units = [];
    if (limit <= 0)
        return units;
    const seenFiles = new Set();
    for (let i = events.length - 1; i >= 0 && units.length < limit; i -= 1) {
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
        const files = filesAfter(events, i).filter((file) => {
            if (seenFiles.has(file.path))
                return false;
            seenFiles.add(file.path);
            return true;
        });
        units.push({ kind: 'message', content: blocks, files });
    }
    return units;
}
/**
 * 按时间从早到晚挑出最多 limit 个单元：live 且本轮未结束时，待办审批 / 提问
 * 算最新一条，其余名额由新到旧补消息。
 */
export function pickPullUnits(snapshot, limit = 1) {
    const count = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
    const newestFirst = [];
    if (snapshot.live) {
        const open = openTurnStart(snapshot.events);
        if (open !== undefined) {
            if (hasPendingApproval(snapshot.events, open))
                newestFirst.push({ kind: 'approval' });
            else if (snapshot.questions.length > 0)
                newestFirst.push({ kind: 'question' });
        }
    }
    if (newestFirst.length < count) {
        newestFirst.push(...recentMessages(snapshot.events, count - newestFirst.length));
    }
    return newestFirst.reverse();
}
//# sourceMappingURL=pull.js.map