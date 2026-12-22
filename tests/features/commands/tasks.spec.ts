/**
 * /tasks：读宿主任务投影展示任务树或待办；manager 用替身，只验证读取归一、分页与文案。
 */
import { describe, it, expect, vi } from 'vitest';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import type { SessionManager, SessionRecord, SessionTaskList } from '../../../src/features/session/index.ts';
import type { Logger } from '../../../src/types.ts';
import { tasksCommand } from '../../../src/features/commands/tasks.ts';
import { usageHint } from '../../../src/features/commands/args.ts';

const CURRENT = 'session-9d2c4410-2222-2222-2222-222222222222';
const OTHER = 'session-04de1556-8c54-4b78-93e1-5714e079fca6';
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const sendText = async () => {};

function record(sessionId: string, title?: string): SessionRecord {
  return { sessionId, agent: { session: { snapshotEvents: () => [] } } } as unknown as SessionRecord;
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
  it('展示当前会话的任务树，按深度优先展开并标出状态', async () => {
    const tasks: SessionTaskList = {
      kind: 'timeline',
      title: '发布新版本',
      tasks: [
        { title: '收尾', status: 'done' },
        { title: '调研', status: 'active' },
        { title: '读代码', status: 'done' },
        { title: '写方案', status: 'pending' },
        { title: '等审批', status: 'blocked' },
        { title: '暂停项', status: 'paused' },
      ],
    };
    const out = await run('', {
      current: record(CURRENT),
      tasks: { kind: 'empty', tasks: [] },
      currentTasks: tasks,
      titles: { [CURRENT]: '当前任务' },
    });
    expect(out).toBe([
      '### 📋 任务列表（6 个）',
      '',
      '**会话**: 「当前任务」 · `#9d2c4410`',
      '**任务树**: 发布新版本',
      '**进度**: 已完成 2 · 进行中 1 · 待开始 1 · 已暂停 1 · 已阻塞 1',
      '',
      '1. 收尾 · 已完成',
      '2. 调研 · 进行中',
      '3. 读代码 · 已完成',
      '4. 写方案 · 待开始',
      '5. 等审批 · 已阻塞',
      '6. 暂停项 · 已暂停',
    ].join('\n'));
  });

  it('展示待办清单并保留原顺序', async () => {
    const out = await run('', {
      current: record(CURRENT),
      tasks: {
        kind: 'todo',
        tasks: [
          { title: '写测试', status: 'pending' },
          { title: '跑测试', status: 'active' },
          { title: '提交', status: 'done' },
        ],
      },
    });
    expect(out).toBe([
      '### 📋 任务列表（3 个）',
      '',
      '**会话**: `#9d2c4410`',
      '**进度**: 已完成 1 · 进行中 1 · 待开始 1',
      '',
      '1. 写测试 · 待开始',
      '2. 跑测试 · 进行中',
      '3. 提交 · 已完成',
    ].join('\n'));
  });

  it('没有活动会话或没有任务时只提示还没有任务', async () => {
    expect(await run('')).toBe('### 📋 任务列表（0 个）\n\n还没有任务');
    expect(await run('', { current: record(CURRENT), tasks: { kind: 'empty', tasks: [] } }))
      .toBe('### 📋 任务列表（0 个）\n\n**会话**: `#9d2c4410`\n\n还没有任务');
    expect(await run('', { current: record(CURRENT), tasks: { kind: 'timeline', title: '', tasks: [] } }))
      .toBe('### 📋 任务列表（0 个）\n\n**会话**: `#9d2c4410`\n\n还没有任务');
  });

  it('指定冷会话时先接回并分页，翻页链接带上会话', async () => {
    const tasks: SessionTaskList = {
      kind: 'todo',
      tasks: Array.from({ length: 12 }, (_, index) => ({ title: `任务 ${index + 1}`, status: 'pending' as const })),
    };
    const out = await run(`#04de1556 2`, {
      other: record(OTHER),
      tasks,
      titles: { [OTHER]: '另一个任务' },
    });
    expect(out).toContain('### 📋 任务列表（12 个）');
    expect(out).toContain('**会话**: 「另一个任务」 · `#04de1556`');
    expect(out).toContain('11. 任务 11 · 待开始');
    expect(out).toContain('12. 任务 12 · 待开始');
    expect(out).not.toContain('1. 任务 1 · 待开始');
    expect(out).toContain('上一页');
    expect(out).toContain('第 2/2 页');
    expect(out).toContain('/tasks #04de1556 1');
    expect(out).not.toContain('/tasks #04de1556 3');
  });

  it('当前会话翻页使用不带会话的页码命令', async () => {
    const tasks: SessionTaskList = {
      kind: 'todo',
      tasks: Array.from({ length: 11 }, (_, index) => ({ title: `任务 ${index + 1}`, status: 'pending' as const })),
    };
    const out = await run('1', { current: record(CURRENT), tasks });
    expect(out).toContain('第 1/2 页');
    expect(out).toContain('/tasks 2');
    expect(out).not.toContain('/tasks 0');
  });

  it('页码越界给出回到第 1 页的入口', async () => {
    const tasks: SessionTaskList = {
      kind: 'todo',
      tasks: [{ title: '唯一任务', status: 'pending' }],
    };
    const out = await run('3', { current: record(CURRENT), tasks });
    expect(out).toContain('⚠️ 第 3 页没有内容（共 1 页）');
    expect(out).toContain('/tasks 1');
  });

  it('拒绝非数字页码和多余参数，并给用法入口', async () => {
    const current = record(CURRENT);
    expect(await run('#9d2c4410 x', { current })).toBe(`⚠️ 页码必须是正整数${usageHint('tasks')}`);
    expect(await run('2 extra', { current })).toBe(`⚠️ 页码之后不能再接参数${usageHint('tasks')}`);
    expect(await run('#9d2c4410 2 extra', { current })).toBe(`⚠️ 只能给一个会话和一页${usageHint('tasks')}`);
  });

  it('目标接不回来时转交它的失败回执', async () => {
    const out = await run('#deadbeef', { current: record(CURRENT), failOpen: true });
    expect(out).toBe('⚠️ 不认识这个会话: #deadbeef');
  });
});
