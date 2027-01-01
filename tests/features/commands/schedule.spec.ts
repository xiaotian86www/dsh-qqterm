/**
 * /schedule：只做宿主定时任务的管理动作；宿主用替身，验证解析、分页、文案与并发参数。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolveShortId } from '../../../src/host/short-id.ts';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import type {
  ScheduleActionResult,
  ScheduleClearResult,
  ScheduleFindResult,
  SchedulePort,
  ScheduleTaskInfo,
} from '../../../src/features/schedule-port.ts';
import type { Logger } from '../../../src/types.ts';
import { scheduleCommand } from '../../../src/features/commands/schedule.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const sendText = async () => {};

const PAUSE_ID = 't:aaaa1111';
const RUN_ID = 't:bbbb2222';
const REMOVE_ID = 't:cccc3333';
const UPDATED = '2026-12-31T23:00:00.000Z';

function task(overrides: Partial<ScheduleTaskInfo> & { id: string }): ScheduleTaskInfo {
  return {
    title: '未命名',
    status: 'active',
    targetKind: 'session',
    ...overrides,
  };
}

function makePort(tasks: readonly ScheduleTaskInfo[], overrides: Partial<SchedulePort> = {}): SchedulePort {
  return {
    list: vi.fn(async () => [...tasks]),
    find: vi.fn(async (rawId: string): Promise<ScheduleFindResult> => {
      const resolved = resolveShortId('schedule', tasks.map((item) => item.id), rawId);
      if (!resolved.ok) {
        return {
          ok: false,
          reason: resolved.reason === 'ambiguous' || resolved.reason === 'not-found' ? resolved.reason : 'too-short',
        };
      }
      const found = tasks.find((item) => item.id === resolved.id);
      return found === undefined ? { ok: false, reason: 'not-found' } : { ok: true, task: found };
    }),
    setActive: vi.fn(async (): Promise<ScheduleActionResult> => ({ ok: true })),
    run: vi.fn(async (): Promise<ScheduleActionResult> => ({ ok: true })),
    remove: vi.fn(async (): Promise<ScheduleActionResult> => ({ ok: true })),
    clearEnded: vi.fn(async (): Promise<ScheduleClearResult> => ({ ok: true, deleted: 0 })),
    ...overrides,
  };
}

async function run(raw: string, port: SchedulePort | undefined): Promise<string> {
  const command = scheduleCommand({
    manager: {} as never,
    logger,
    sendText,
    schedule: () => port,
  });
  const ctx: CommandContext = { name: 'schedule', raw, text: `/schedule ${raw}` };
  const result = await command.handler(ctx);
  if (typeof result !== 'string') throw new Error('expected text result');
  return result;
}

describe('/schedule', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('没有任务时给出空列表标题', async () => {
    const port = makePort([]);
    expect(await run('', port)).toBe('### ⏰ 定时任务（0 个）\n\n还没有定时任务');
    expect(port.list).toHaveBeenCalledTimes(1);
  });

  it('列表展示状态、短 id 与目标类型，并按每页 10 条分页', async () => {
    const tasks = Array.from({ length: 12 }, (_, index) => {
      const n = index + 1;
      const status = n % 4 === 1 ? 'active' : n % 4 === 2 ? 'active' : n % 4 === 3 ? 'paused' : 'ended';
      return task({
        id: `t:${String(n).padStart(8, '0')}`,
        title: `任务 ${n}`,
        status,
        targetKind: n % 3 === 1 ? 'session' : n % 3 === 2 ? 'new_once' : 'new',
        executionActive: n === 2 ? true : undefined,
      });
    });
    const port = makePort(tasks);
    const first = await run('', port);
    expect(first).toContain('### ⏰ 定时任务（12 个）');
    expect(first).toContain('1. 任务 1 · ⏳ 待开始 · `t:00000001` · 已有会话');
    expect(first).toContain('2. 任务 2 · ⚡ 执行中 · `t:00000002` · 首次新建会话');
    expect(first).toContain('3. 任务 3 · ⏸️ 已暂停 · `t:00000003` · 每次新建会话');
    expect(first).toContain('4. 任务 4 · ✅ 已结束 · `t:00000004` · 已有会话');
    expect(first).toContain('10. 任务 10');
    expect(first).not.toContain('11. 任务 11');
    expect(first).toContain('第 1/2 页');
    expect(first).not.toContain('上一页');
    expect(first).toContain('下一页');

    const second = await run('2', port);
    expect(second).not.toContain('10. 任务 10');
    expect(second).toContain('11. 任务 11');
    expect(second).toContain('12. 任务 12');
    expect(second).toContain('上一页');
    expect(second).not.toContain('下一页');
    expect(second).toContain('第 2/2 页');
  });

  it('页码越界给出共几页和回到第一页的入口', async () => {
    const port = makePort([task({ id: PAUSE_ID })]);
    const text = await run('3', port);
    expect(text).toContain('⚠️ 第 3 页没有内容（共 1 页）');
    expect(text).toContain('回到第 1 页');
  });

  it('详情展示标题、id、状态、目标与相对执行时间', async () => {
    const port = makePort([task({
      id: PAUSE_ID,
      title: '日报 *汇总*',
      targetKind: 'new',
      scheduledAt: '2027-01-01T01:30:00.000Z',
      lastDeliveryAt: '2026-12-31T23:00:00.000Z',
    })]);
    expect(await run('view AAAA1111', port)).toBe([
      '### ⏰ 定时任务',
      '',
      '**标题**: 日报 汇总',
      '**id**: `t:aaaa1111`',
      '**状态**: ⏳ 待开始',
      '**目标**: 每次新建会话',
      '**下次执行**: 1h30m 后',
      '**上次投递**: 1h 前',
      '',
      '<qqbot-cmd-input text="/schedule" show="返回列表"/>',
    ].join('\n'));
  });

  it('暂停任务的详情用计划时间，不冒充下次执行', async () => {
    const port = makePort([task({
      id: PAUSE_ID,
      status: 'paused',
      scheduledAt: '2026-12-31T22:00:00.000Z',
    })]);
    const text = await run('view aaaa1111', port);
    expect(text).toContain('**状态**: ⏸️ 已暂停');
    expect(text).toContain('**计划时间**: 2h 前');
    expect(text).not.toContain('下次执行');
  });

  it('按宿主短 id 规则匹配：不区分大小写与唯一前缀，歧义、过短与宿主完整 id 都回绝', async () => {
    const tasks = [
      task({ id: 't:abcdef12', title: '甲' }),
      task({ id: 't:abcdef34', title: '乙' }),
      task({ id: 't:1234abcd', title: '丙' }),
    ];
    const port = makePort(tasks);
    expect(await run('view abcdef', port)).toContain('定时任务 id 不唯一');
    expect(await run('view ABCDEF1', port)).toContain('**标题**: 甲');
    expect(await run('view t:ABCDEF1', port)).toContain('**标题**: 甲');
    expect(await run('view t:1234ABCD', port)).toContain('**标题**: 丙');
    expect(await run('view 1234ABCD', port)).toContain('**标题**: 丙');
    expect(await run('view schedule-ABCDEF34', port)).toBe('⚠️ 定时任务不存在');
    expect(await run('view t:abc', port)).toContain('定时任务 id 位数不足');
    expect(await run('view t:deadbeef', port)).toBe('⚠️ 定时任务不存在');
  });

  it('短 id 重复时回绝不唯一，不替用户选任务', async () => {
    const port = makePort([
      task({ id: 't:abcdef12', title: '甲' }),
      task({ id: 't:abcdef12', title: '乙' }),
    ]);
    expect(await run('view t:abcdef12', port)).toBe('⚠️ 定时任务 id 不唯一');
    expect(await run('view abcdef', port)).toBe('⚠️ 定时任务 id 不唯一');
  });

  it('暂停、恢复、立即执行、删除都带乐观并发参数并回执标题与短 id', async () => {
    const tasks = [
      task({ id: PAUSE_ID, title: '晨报', updatedAt: UPDATED }),
      task({ id: RUN_ID, title: '巡检', updatedAt: UPDATED }),
      task({ id: REMOVE_ID, title: '清理' }),
    ];
    const port = makePort(tasks);
    expect(await run('pause aaaa', port)).toBe('✅ 已暂停定时任务「晨报」 · `t:aaaa1111`');
    expect(port.setActive).toHaveBeenLastCalledWith(PAUSE_ID, false, UPDATED);
    expect(await run('resume t:aaaa1111', port)).toBe('✅ 已恢复定时任务「晨报」 · `t:aaaa1111`');
    expect(port.setActive).toHaveBeenLastCalledWith(PAUSE_ID, true, UPDATED);
    expect(await run('run t:BBBB', port)).toBe('✅ 已提交立即执行「巡检」 · `t:bbbb2222`');
    expect(port.run).toHaveBeenLastCalledWith(RUN_ID);
    expect(await run('remove cccc', port)).toBe('✅ 已删除定时任务「清理」 · `t:cccc3333`');
    expect(port.remove).toHaveBeenLastCalledWith(REMOVE_ID, null);
  });

  it('失败按类别回执，不把宿主原始错误抛给用户', async () => {
    const base = task({ id: PAUSE_ID, title: '晨报', updatedAt: UPDATED });
    const port = makePort([base], {
      setActive: vi.fn()
        .mockResolvedValueOnce({ ok: false, reason: 'conflict' })
        .mockResolvedValueOnce({ ok: false, reason: 'invalid' }),
      run: vi.fn()
        .mockResolvedValueOnce({ ok: false, reason: 'pending' })
        .mockResolvedValueOnce({ ok: false, reason: 'archived' }),
      remove: vi.fn(async () => ({ ok: false, reason: 'failed' })),
    });
    expect(await run('pause aaaa', port)).toBe('⚠️ 暂停定时任务失败: 任务已变化');
    expect(await run('resume aaaa', port)).toBe('⚠️ 恢复定时任务失败: 没有可用的后续时间');
    expect(await run('run aaaa', port)).toBe('⚠️ 立即执行失败: 任务已在执行');
    expect(await run('run aaaa', port)).toBe('⚠️ 立即执行失败: 目标会话已归档');
    expect(await run('remove aaaa', port)).toBe('❌ 删除定时任务失败');
  });

  it('动作收到 not-found 时回任务不存在', async () => {
    const port = makePort([task({ id: PAUSE_ID })], {
      setActive: vi.fn(async () => ({ ok: false, reason: 'not-found' as const })),
    });
    expect(await run('pause aaaa', port)).toBe('⚠️ 定时任务不存在');
  });

  it('动作收到 ambiguous 时回任务 id 不唯一', async () => {
    const port = makePort([task({ id: PAUSE_ID })], {
      setActive: vi.fn(async () => ({ ok: false, reason: 'ambiguous' as const })),
    });
    expect(await run('pause aaaa', port)).toBe('⚠️ 定时任务 id 不唯一');
  });

  it('清理已结束任务：0 个与 N 个分别回执，失败有原因', async () => {
    const port = makePort([], {
      clearEnded: vi.fn()
        .mockResolvedValueOnce({ ok: true, deleted: 0 })
        .mockResolvedValueOnce({ ok: true, deleted: 3 })
        .mockResolvedValueOnce({ ok: false, reason: 'failed' }),
    });
    expect(await run('clear', port)).toBe('✅ 没有已结束的定时任务');
    expect(await run('clear', port)).toBe('✅ 已清理 3 个已结束的定时任务');
    expect(await run('clear', port)).toBe('❌ 清理已结束的定时任务失败');
  });

  it('读取失败只回读取失败', async () => {
    const port = makePort([], { list: vi.fn(async () => { throw new Error('boom'); }) });
    expect(await run('', port)).toBe('⚠️ 读取定时任务失败');
  });

  it('参数错误分别指出缺 id、多参数、非法页码和未知子命令', async () => {
    const port = makePort([task({ id: PAUSE_ID })]);
    expect(await run('view', port)).toContain('⚠️ 缺少定时任务 id');
    expect(await run('pause aaaa extra', port)).toContain('⚠️ 只能给一个定时任务 id');
    expect(await run('clear extra', port)).toContain('⚠️ clear 不接受参数');
    expect(await run('1 2', port)).toContain('⚠️ 页码之后不能再接参数');
    expect(await run('0', port)).toContain('⚠️ 页码必须是正整数');
    expect(await run('wat', port)).toContain('⚠️ 未知子命令: wat');
    expect(port.list).not.toHaveBeenCalled();
  });

  it('宿主没有 schedule 服务时按未知指令回绝', async () => {
    const command = scheduleCommand({
      manager: {} as never,
      logger,
      sendText,
      schedule: () => undefined,
    });
    expect(command.available?.()).toBe(false);
    const ctx: CommandContext = { name: 'schedule', raw: '', text: '/schedule' };
    expect(await command.handler(ctx)).toContain('⚠️ 没有 `/schedule` 这个指令。');
  });
});
