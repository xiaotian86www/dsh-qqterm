import type { SessionProjectionsLike } from '../host-port.ts';

/** 宿主时间线的 retired 任务与待办的 in_progress 都归一成同一组展示状态。 */
export type SessionTaskStatus = 'pending' | 'active' | 'paused' | 'blocked' | 'done';

export interface SessionTask {
  title: string;
  status: SessionTaskStatus;
  /** 在任务树里的层级，顶层为 0；待办没有层级，恒为 0。 */
  depth: number;
}

export type SessionTaskList =
  | { kind: 'timeline'; title: string; tasks: SessionTask[] }
  | { kind: 'todo'; tasks: SessionTask[] }
  | { kind: 'empty'; tasks: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const TIMELINE_STATUSES = new Set<SessionTaskStatus>(['pending', 'active', 'paused', 'blocked', 'done']);

function readTimeline(raw: unknown): SessionTaskList | undefined {
  if (!isRecord(raw)) return undefined;
  const view = isRecord(raw.view) ? raw.view : raw;
  if (!Array.isArray(view.trees)) return undefined;
  const activeId = typeof view.activeTreeId === 'string' ? view.activeTreeId : undefined;
  const tree = view.trees.find((item): item is Record<string, unknown> =>
    isRecord(item) && item.id === activeId,
  );
  if (tree === undefined) return undefined;

  // 宿主只展示 activeTreeId 对应的树的可见子树：retired 任务连同其子任务一起隐去。
  const children = new Map<string | null, Array<{ id: string; title: string; status: SessionTaskStatus }>>();
  for (const item of Array.isArray(tree.tasks) ? tree.tasks : []) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.title !== 'string') continue;
    if (typeof item.status !== 'string' || !TIMELINE_STATUSES.has(item.status as SessionTaskStatus)) continue;
    const parent = typeof item.parent === 'string' ? item.parent : null;
    const group = children.get(parent) ?? [];
    group.push({ id: item.id, title: item.title, status: item.status as SessionTaskStatus });
    children.set(parent, group);
  }
  const tasks: SessionTask[] = [];
  const visited = new Set<string>();
  const walk = (parent: string | null, depth: number): void => {
    for (const item of children.get(parent) ?? []) {
      if (visited.has(item.id)) continue;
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

function readTodo(raw: unknown): SessionTaskList | undefined {
  if (!Array.isArray(raw)) return undefined;
  const tasks: SessionTask[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.content !== 'string') continue;
    let status: SessionTaskStatus;
    if (item.status === 'pending') status = 'pending';
    else if (item.status === 'in_progress') status = 'active';
    else if (item.status === 'completed') status = 'done';
    else continue;
    tasks.push({ title: item.content, status, depth: 0 });
  }
  return { kind: 'todo', tasks };
}

/** 时间线有活动任务树时以它为准（此时宿主默认不再维护待办）；投影缺失或读失败按无数据降级。 */
export function readSessionTaskList(
  projections: SessionProjectionsLike,
  sessionId: string,
  onUnavailable?: (key: string, error: unknown) => void,
): SessionTaskList {
  const read = (key: string): unknown => {
    try {
      return projections.projection(sessionId, key);
    } catch (error) {
      onUnavailable?.(key, error);
      return undefined;
    }
  };
  const timeline = readTimeline(read('timeline'));
  if (timeline !== undefined) return timeline;
  const todo = readTodo(read('todos'));
  if (todo !== undefined) return todo;
  return { kind: 'empty', tasks: [] };
}
