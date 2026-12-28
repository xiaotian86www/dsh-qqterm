/** 任务投影归一：只认宿主的活动时间线树；没有活动树才回落到待办。 */
import { describe, it, expect, vi } from 'vitest';
import { readSessionTaskList } from '../../../src/features/session/session-tasks.ts';
import type { SessionProjectionsLike } from '../../../src/features/host-port.ts';

function projections(values: Record<string, unknown>, thrown: Record<string, Error> = {}): SessionProjectionsLike {
  return {
    snapshot: () => undefined,
    stateOf: (_sessionId: string, key: string) => {
      const error = thrown[key];
      if (error !== undefined) throw error;
      return values[key];
    },
  };
}

describe('readSessionTaskList', () => {
  it('活动树按兄弟顺序深度优先展开，隐藏 retired 任务及其子树', () => {
    const result = readSessionTaskList(projections({
      timeline: {
        view: {
          activeTreeId: 'active',
          trees: [
            { id: 'old', title: '旧树', tasks: [{ id: 'old-1', parent: null, title: '旧任务', status: 'pending' }] },
            {
              id: 'active',
              title: '发布新版本',
              tasks: [
                { id: 'b', parent: null, title: '收尾', status: 'done' },
                { id: 'a', parent: null, title: '调研', status: 'active' },
                { id: 'a1', parent: 'a', title: '读代码', status: 'done' },
                { id: 'a2', parent: 'a', title: '写方案', status: 'pending' },
                { id: 'r', parent: null, title: '废弃', status: 'retired' },
                { id: 'r1', parent: 'r', title: '废弃子项', status: 'pending' },
                { id: 'blocked', parent: null, title: '等审批', status: 'blocked' },
                { id: 'paused', parent: null, title: '暂停项', status: 'paused' },
              ],
            },
          ],
        },
      },
    }), 'session-1');
    expect(result).toEqual({
      kind: 'timeline',
      title: '发布新版本',
      tasks: [
        { title: '收尾', status: 'done', depth: 0 },
        { title: '调研', status: 'active', depth: 0 },
        { title: '读代码', status: 'done', depth: 1 },
        { title: '写方案', status: 'pending', depth: 1 },
        { title: '等审批', status: 'blocked', depth: 0 },
        { title: '暂停项', status: 'paused', depth: 0 },
      ],
    });
  });

  it('没有活动树时回落到待办，并映射 in_progress / completed', () => {
    const result = readSessionTaskList(projections({
      timeline: { view: { activeTreeId: null, trees: [{ id: 't', title: '未激活', tasks: [] }] } },
      todos: [
        { content: '写测试', status: 'pending' },
        { content: '跑测试', status: 'in_progress' },
        { content: '提交', status: 'completed' },
      ],
    }), 'session-1');
    expect(result).toEqual({
      kind: 'todo',
      tasks: [
        { title: '写测试', status: 'pending', depth: 0 },
        { title: '跑测试', status: 'active', depth: 0 },
        { title: '提交', status: 'done', depth: 0 },
      ],
    });
  });

  it('时间线有活动树但任务全 retired 时仍按时间线返回空清单，不改读待办', () => {
    const result = readSessionTaskList(projections({
      timeline: { view: { activeTreeId: 't', trees: [{ id: 't', title: '归档计划', tasks: [{ id: 'x', parent: null, title: '完成了', status: 'retired' }] }] } },
      todos: [{ content: '不该出现', status: 'pending' }],
    }), 'session-1');
    expect(result).toEqual({ kind: 'timeline', title: '归档计划', tasks: [] });
  });

  it('忽略缺字段、未知状态和找不到父任务的任务', () => {
    const result = readSessionTaskList(projections({
      todos: [
        null,
        { content: 42, status: 'pending' },
        { content: '未知状态', status: 'cancelled' },
        { content: '正常', status: 'pending' },
      ],
      timeline: { view: { activeTreeId: 't', trees: [{ id: 't', title: 7, tasks: [
        { id: 'orphan', parent: 'missing', title: '孤儿', status: 'pending' },
        { id: 'bad', parent: null, title: '坏状态', status: 'weird' },
        { id: 'ok', parent: null, title: 3, status: 'pending' },
        { id: 'ok2', parent: null, title: '正常', status: 'active' },
      ] }] } },
    }), 'session-1');
    expect(result).toEqual({ kind: 'timeline', title: '', tasks: [{ title: '正常', status: 'active', depth: 0 }] });
  });

  it('单个投影读取失败时记下键并继续尝试另一个，全部没有数据才算空', () => {
    const errors: string[] = [];
    const result = readSessionTaskList(projections({
      todos: [{ content: '兜底待办', status: 'pending' }],
    }, { timeline: new Error('timeline boom') }), 'session-1', (key) => errors.push(key));
    expect(result).toEqual({ kind: 'todo', tasks: [{ title: '兜底待办', status: 'pending', depth: 0 }] });
    expect(errors).toEqual(['timeline']);

    const onUnavailable = vi.fn();
    expect(readSessionTaskList(projections({}, {
      timeline: new Error('timeline boom'),
      todos: new Error('todos boom'),
    }), 'session-1', onUnavailable)).toEqual({ kind: 'empty', tasks: [] });
    expect(onUnavailable).toHaveBeenCalledTimes(2);
  });
});
