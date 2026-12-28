function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const TIMELINE_STATUSES = new Set(['pending', 'active', 'paused', 'blocked', 'done']);
function readTimeline(raw) {
    if (!isRecord(raw))
        return undefined;
    const view = isRecord(raw.view) ? raw.view : raw;
    if (!Array.isArray(view.trees))
        return undefined;
    const activeId = typeof view.activeTreeId === 'string' ? view.activeTreeId : undefined;
    const tree = view.trees.find((item) => isRecord(item) && item.id === activeId);
    if (tree === undefined)
        return undefined;
    // 宿主只展示 activeTreeId 对应的树的可见子树：retired 任务连同其子任务一起隐去。
    const children = new Map();
    for (const item of Array.isArray(tree.tasks) ? tree.tasks : []) {
        if (!isRecord(item) || typeof item.id !== 'string' || typeof item.title !== 'string')
            continue;
        if (typeof item.status !== 'string' || !TIMELINE_STATUSES.has(item.status))
            continue;
        const parent = typeof item.parent === 'string' ? item.parent : null;
        const group = children.get(parent) ?? [];
        group.push({ id: item.id, title: item.title, status: item.status });
        children.set(parent, group);
    }
    const tasks = [];
    const visited = new Set();
    const walk = (parent, depth) => {
        for (const item of children.get(parent) ?? []) {
            if (visited.has(item.id))
                continue;
            visited.add(item.id);
            tasks.push({ title: item.title, status: item.status, depth });
            walk(item.id, depth + 1);
        }
    };
    walk(null, 0);
    return {
        kind: 'timeline',
        title: typeof tree.title === 'string' ? tree.title : '',
        tasks,
    };
}
function readTodo(raw) {
    if (!Array.isArray(raw))
        return undefined;
    const tasks = [];
    for (const item of raw) {
        if (!isRecord(item) || typeof item.content !== 'string')
            continue;
        let status;
        if (item.status === 'pending')
            status = 'pending';
        else if (item.status === 'in_progress')
            status = 'active';
        else if (item.status === 'completed')
            status = 'done';
        else
            continue;
        tasks.push({ title: item.content, status, depth: 0 });
    }
    return { kind: 'todo', tasks };
}
/** 时间线有活动任务树时以它为准（此时宿主默认不再维护待办）；投影缺失或读失败按无数据降级。 */
export function readSessionTaskList(projections, sessionId, onUnavailable) {
    const read = (key) => {
        try {
            return projections.projection(sessionId, key);
        }
        catch (error) {
            onUnavailable?.(key, error);
            return undefined;
        }
    };
    const timeline = readTimeline(read('timeline'));
    if (timeline !== undefined)
        return timeline;
    const todo = readTodo(read('todos'));
    if (todo !== undefined)
        return todo;
    return { kind: 'empty', tasks: [] };
}
//# sourceMappingURL=session-tasks.js.map