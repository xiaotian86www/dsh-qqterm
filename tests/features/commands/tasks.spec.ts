/**
 * /tasks：读宿主任务投影展示任务树或待办；manager 用替身，只验证读取归一、分页与文案。
 */
import { describe, it, expect, vi } from 'vitest';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import type { SessionManager, SessionRecord, SessionTaskList } from '../../../src/features/session/index.ts';
import type { Logger } from '../../../src/types.ts';
import { tasksCommand } from '../../../src/features/commands/tasks.ts';
import { usageHint } from '../../../src/features/commands/args.ts';
import {
  sessionArchiveLink,
  sessionDiffLink,
  sessionPullLink,
  sessionReplyLink,
  sessionResumeLink,
  sessionStatusLink,
  sessionStopLink,
  sessionTasksLink,
} from '../../../src/features/session-source.ts';

const CURRENT = 'session-9d2c4410-2222-2222-2222-222222222222';
const OTHER = 'session-04de1556-8c54-4b78-93e1-5714e079fca6';
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const sendText = async () => {};
const CURRENT_LINKS = `

${sessionReplyLink(CURRENT)} · ${sessionPullLink(CURRENT)} · ${sessionStatusLink(CURRENT)} · ${sessionTasksLink(CURRENT)} · ${sessionDiffLink(CURRENT)} · ${sessionResumeLink(CURRENT)} · ${sessionStopLink(CURRENT)} · ${sessionArchiveLink(CURRENT)}`;
const OTHER_LINKS = `

${sessionReplyLink(OTHER)} · ${sessionPullLink(OTHER)} · ${sessionStatusLink(OTHER)} · ${sessionTasksLink(OTHER)} · ${sessionDiffLink(OTHER)} · ${sessionResumeLink(OTHER)} · ${sessionStopLink(OTHER)} · ${sessionArchiveLink(OTHER)}`;

function record(sessionId: string, title?: string): SessionRecord {
  return { sessionId, agent: { session: { readEvents: async () => [] } } } as unknown as SessionRecord;
}

function makeManager(options: {
  current?: SessionRecord;
  other?: SessionRecord;
  tasks?: SessionTaskList;
  currentTasks?: SessionTaskList;
  titles?: Record<string, string>;
  failOpen?: boolean;
} = {}) {
  const current = options.current;
  const other = options.other;
  const lookup = (sessionId?: string): SessionRecord | undefined => {
    if (sessionId === undefined) return current;
    if (current?.sessionId === sessionId) return current;
    if (other?.sessionId === sessionId) return other;
    return undefined;
  };
  const manager = {
    getSessionRecord: vi.fn((sessionId?: string) => lookup(sessionId)),
    taskListOf: vi.fn((sessionId?: string) => {
      if (sessionId === undefined) return options.currentTasks ?? options.tasks;
      if (sessionId === OTHER) return options.tasks;
      return options.currentTasks ?? options.tasks;
    }),
    sessionTitle: vi.fn((sessionId: string) => options.titles?.[sessionId]),
    isCurrentSession: vi.fn((sessionId: string) => sessionId === current?.sessionId),
    sessionReferencesAvailable: vi.fn(() => false),
    openSessionTarget: vi.fn(async (raw: string) => {
      if (options.failOpen === true) return { ok: false as const, stage: 'resolve' as const, error: `不认识这个会话: ${raw}` };
      if (raw.includes('04de1556') && other !== undefined) {
        return { ok: true as const, target: { sessionId: OTHER }, record: other };
      }
      return { ok: false as const, stage: 'resolve' as const, error: `不认识这个会话: ${raw}` };
    }),
  };
  return manager;
}

async function run(raw: string, options: Parameters<typeof makeManager>[0] = {}): Promise<string> {
  const manager = makeManager(options);
  const command = tasksCommand({ manager: manager as unknown as SessionManager, logger, sendText } as never);
  const ctx: CommandContext = { name: 'tasks', raw, text: raw };
  const result = await command.handler(ctx);
  if (typeof result !== 'string') throw new Error('expected text result');
  return result;
}

describe('/tasks 命令', () => {
  it('展示当前会话的任务树，按层级编号并标出状态', async () => {
    const tasks: SessionTaskList = {
      kind: 'timeline',
      title: '发布新版本',
      tasks: [
        { title: '收尾', status: 'done', depth: 0 },
        { title: '调研', status: 'active', depth: 0 },
        { title: '读代码', status: 'done', depth: 1 },
        { title: '写方案', status: 'pending', depth: 1 },
        { title: '等审批', status: 'blocked', depth: 2 },
        { title: '暂停项', status: 'paused', depth: 0 },
      ],
    };
    const out = await run('', {
      current: record(CURRENT),
      tasks: { kind: 'empty', tasks: [] },
      currentTasks: tasks,
      titles: { [CURRENT]: '当前任务' },
    });
    expect(out).toBe([
      '### 📋 任务（6 个）',
      '',
      '**会话**: 「当前任务」 · `s:9d2c4410`',
      '**任务树**: 发布新版本',
      '**进度**: 已完成 2 个',
      '',
      '1. 收尾 · ✅',
      '2. 调研 · ⚡',
      '2.1. 读代码 · ✅',
      '2.2. 写方案 · ⏳',
      '2.2.1. 等审批 · ⛔',
      '3. 暂停项 · ⏸️',
    ].join('\n') + CURRENT_LINKS);
  });

  it('任务树翻页时子任务仍按整棵树的层级编号，不从头计数', async () => {
    const tasks: SessionTaskList = {
      kind: 'timeline',
      title: '分页树',
      tasks: [
        { title: '根任务', status: 'active', depth: 0 },
        ...Array.from({ length: 10 }, (_, index) => ({
          title: `子任务 ${index + 1}`,
          status: 'pending' as const,
          depth: 1,
        })),
      ],
    };
    const first = await run('1', { current: record(CURRENT), tasks });
    expect(first).toContain('1. 根任务 · ⚡');
    expect(first).toContain('1.9. 子任务 9 · ⏳');
    const second = await run('2', { current: record(CURRENT), tasks });
    expect(second).toContain('1.10. 子任务 10 · ⏳');
    expect(second).not.toContain('\n10. 子任务 10');
  });

  it('展示待办清单并保留原顺序', async () => {
    const out = await run('', {
      current: record(CURRENT),
      tasks: {
        kind: 'todo',
        tasks: [
          { title: '写测试', status: 'pending', depth: 0 },
          { title: '跑测试', status: 'active', depth: 0 },
          { title: '提交', status: 'done', depth: 0 },
        ],
      },
    });
    expect(out).toBe([
      '### 📋 任务（3 个）',
      '',
      '**会话**: `s:9d2c4410`',
      '**进度**: 已完成 1 个',
      '',
      '1. 写测试 · ⏳',
      '2. 跑测试 · ⚡',
      '3. 提交 · ✅',
    ].join('\n') + CURRENT_LINKS);
  });

  it('没有活动会话或没有任务时只提示还没有任务', async () => {
    expect(await run('')).toBe('### 📋 任务（0 个）\n\n还没有任务');
    expect(await run('', { current: record(CURRENT), tasks: { kind: 'empty', tasks: [] } }))
      .toBe('### 📋 任务（0 个）\n\n**会话**: `s:9d2c4410`\n\n还没有任务' + CURRENT_LINKS);
    expect(await run('', { current: record(CURRENT), tasks: { kind: 'timeline', title: '', tasks: [] } }))
      .toBe('### 📋 任务（0 个）\n\n**会话**: `s:9d2c4410`\n\n还没有任务' + CURRENT_LINKS);
  });

  it('指定冷会话时先接回并分页，翻页链接带上会话', async () => {
    const tasks: SessionTaskList = {
      kind: 'todo',
      tasks: Array.from({ length: 12 }, (_, index) => ({ title: `任务 ${index + 1}`, status: 'pending' as const, depth: 0 })),
    };
    const out = await run(`s:04de1556 2`, {
      other: record(OTHER),
      tasks,
      titles: { [OTHER]: '另一个任务' },
    });
    expect(out).toContain('### 📋 任务（12 个）');
    expect(out).toContain('**会话**: 「另一个任务」 · `s:04de1556`');
    expect(out).toContain('11. 任务 11 · ⏳');
    expect(out).toContain('12. 任务 12 · ⏳');
    expect(out).not.toContain('1. 任务 1 · ⏳');
    expect(out).toContain('上一页');
    expect(out).toContain('第 2/2 页');
    expect(out).toContain('/tasks s:04de1556 1');
    expect(out).not.toContain('/tasks s:04de1556 3');
    // 底部快捷入口排在翻页条之后，并指向这个会话的切换与停止。
    expect(out.endsWith(OTHER_LINKS)).toBe(true);
    expect(out.indexOf('上一页')).toBeLessThan(out.indexOf('show="回复"'));
  });

  it('当前会话翻页使用不带会话的页码命令，尾部同样带切换入口', async () => {
    const tasks: SessionTaskList = {
      kind: 'todo',
      tasks: Array.from({ length: 11 }, (_, index) => ({ title: `任务 ${index + 1}`, status: 'pending' as const, depth: 0 })),
    };
    const out = await run('1', { current: record(CURRENT), tasks });
    expect(out).toContain('第 1/2 页');
    expect(out).toContain('/tasks 2');
    expect(out).not.toContain('/tasks 0');
    expect(out.endsWith(CURRENT_LINKS)).toBe(true);
    expect(out.indexOf('show="下一页"')).toBeLessThan(out.indexOf('show="回复"'));
    expect(out).toContain('show="切换"');
  });

  it('页码越界给出回到第 1 页的入口', async () => {
    const tasks: SessionTaskList = {
      kind: 'todo',
      tasks: [{ title: '唯一任务', status: 'pending', depth: 0 }],
    };
    const out = await run('3', { current: record(CURRENT), tasks });
    expect(out).toContain('⚠️ 第 3 页没有内容（共 1 页）');
    expect(out).toContain('/tasks 1');
    expect(out.endsWith(CURRENT_LINKS)).toBe(true);
  });

  it('拒绝非数字页码和多余参数，并给用法入口', async () => {
    const current = record(CURRENT);
    expect(await run('s:9d2c4410 x', { current })).toBe(`⚠️ 页码必须是正整数${usageHint('tasks')}`);
    expect(await run('2 extra', { current })).toBe(`⚠️ 页码之后不能再接参数${usageHint('tasks')}`);
    expect(await run('s:9d2c4410 2 extra', { current })).toBe(`⚠️ 只能给一个会话和一页${usageHint('tasks')}`);
  });

  it('目标接不回来时转交它的失败回执', async () => {
    const out = await run('s:deadbeef', { current: record(CURRENT), failOpen: true });
    expect(out).toBe('⚠️ 不认识这个会话: s:deadbeef');
  });
});
