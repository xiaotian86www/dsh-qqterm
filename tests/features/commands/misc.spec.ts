/**
 * `/stop` 命令：裸命令停当前、`<id>` 停指定已获取会话、`all` 批量停止。
 *
 * manager 用替身，只验证命令的目标解析与文案；生成中止、后台任务关闭与
 * pending 清理的筛选由 session-manager.spec.ts 覆盖。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CommandDeps, CommandContext } from '../../../src/features/commands/types.ts';
import type { SessionManager } from '../../../src/features/session/index.ts';
import type { SessionRecord } from '../../../src/features/session/types.ts';
import { stopCommand } from '../../../src/features/commands/misc.ts';
import { matchSessionTarget } from '../../../src/features/session/session-id.ts';
import { receiptSessionLinks } from '../../../src/features/session-source.ts';

const CURRENT = 'session-9d2c4410-2222-2222-2222-222222222222';
const OTHER = 'session-04de1556-8c54-4b78-93e1-5714e079fca6';

function record(
  status: 'idle' | 'running',
  opts: { sessionId?: string; title?: string } = {},
) {
  const sessionId = opts.sessionId ?? CURRENT;
  const events = opts.title === undefined
    ? []
    : [{ type: 'session/title', data: { title: opts.title } }];
  const value = {
    sessionId,
    agent: {
      status,
      cancel: vi.fn(),
      session: { id: sessionId, readEvents: async () => events },
    },
  } as unknown as SessionRecord;
  return { value };
}

function makeManager(over: {
  current?: SessionRecord;
  outcome?: { cancelled: boolean; jobs: number };
  allOutcome?: { cancelled: string[]; jobs: number };
  acquired?: SessionRecord[];
  groups?: unknown[];
  switchOutcome?: { ok: boolean; reason?: string; message?: string };
} = {}) {
  const manager = {
    getSessionRecord: vi.fn((sessionId?: string) => sessionId === undefined
      ? over.current
      : [...(over.acquired ?? []), ...(over.current ? [over.current] : [])]
        .find((record) => record.sessionId === sessionId)),
    stopSessionActivity: vi.fn(() => over.outcome ?? { cancelled: false, jobs: 0 }),
    stopAllActivity: vi.fn(() => over.allOutcome ?? { cancelled: [], jobs: 0 }),
    sessionReferencesAvailable: vi.fn(() => false),
    listAcquiredSessions: vi.fn(() => over.acquired ?? []),
    listWorkspaceGroups: vi.fn(async () => over.groups
      ?? [{ sessions: (over.acquired ?? []).map((record) => ({ id: record.sessionId })) }]),
    sessionTitle: vi.fn(async (id: string) => {
      const matched = [...(over.acquired ?? []), ...(over.current ? [over.current] : [])]
        .find((record) => record.sessionId === id);
      const events = (await matched?.agent.session.readEvents()) ?? [];
      const last = [...events].reverse().find((event) => event.type === 'session/title');
      return typeof last?.data?.title === 'string' ? last.data.title : undefined;
    }),
    switchSession: vi.fn(async () => over.switchOutcome ?? { ok: true as const }),
    resolveSessionTarget: vi.fn(async (raw: string) => {
      const groups = await manager.listWorkspaceGroups();
      const entries = groups.flatMap((group) => group.sessions.map((entry) => ({ id: entry.id, ...(entry.title === undefined ? {} : { title: entry.title }) })));
      const matched = matchSessionTarget(entries, raw);
      if (!matched.ok) return { ok: false as const, error: matched.error };
      return { ok: true as const, target: { sessionId: matched.entry.id, ...(matched.entry.title === undefined ? {} : { title: matched.entry.title }) } };
    }),
    openSessionTarget: vi.fn(async (raw: string) => {
      const resolved = await manager.resolveSessionTarget(raw);
      if (!resolved.ok) return { ok: false as const, stage: 'resolve' as const, error: resolved.error };
      const target = resolved.target;
      let record = manager.getSessionRecord(target.sessionId);
      if (record === undefined) {
        const switched = await manager.switchSession(target.sessionId, { openOnly: true });
        if (!switched.ok) {
          return { ok: false as const, stage: 'open' as const, target, reason: switched.reason ?? 'failed', ...(switched.message === undefined ? {} : { message: switched.message }) };
        }
        record = manager.getSessionRecord(target.sessionId);
      }
      if (record === undefined) return { ok: false as const, stage: 'open' as const, target, reason: 'failed' as const, message: '会话没接回来' };
      return { ok: true as const, target, record };
    }),
  } as unknown as SessionManager;
  return manager;
}

function makeCtx(raw: string): CommandContext {
  return { name: '', raw, text: '' };
}

async function run(manager: SessionManager, raw: string): Promise<string> {
  const command = stopCommand({ manager } as CommandDeps);
  const result = await command.handler(makeCtx(raw));
  return typeof result === 'string' ? result : '';
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('/stop', () => {
  it('当前会话在生成时中止，并回已中止', async () => {
    const { value } = record('running');
    const manager = makeManager({ current: value, outcome: { cancelled: true, jobs: 0 } });

    expect(await run(manager, '')).toBe(`⛔ 已中止\n\n${receiptSessionLinks(CURRENT, false)}`);
    expect(manager.stopSessionActivity).toHaveBeenCalledWith(CURRENT);
    expect(manager.stopAllActivity).not.toHaveBeenCalled();
  });

  it('生成中同时有后台任务时两项都回执', async () => {
    const { value } = record('running');
    const manager = makeManager({ current: value, outcome: { cancelled: true, jobs: 2 } });

    expect(await run(manager, ''))
      .toBe(`⛔ 已中止生成，并停止 2 个后台任务\n\n${receiptSessionLinks(CURRENT, false)}`);
    expect(manager.stopSessionActivity).toHaveBeenCalledWith(CURRENT);
  });

  it('当前会话空闲但有后台任务时只停任务', async () => {
    const { value } = record('idle');
    const manager = makeManager({ current: value, outcome: { cancelled: false, jobs: 2 } });

    expect(await run(manager, '')).toBe(`⛔ 已停止 2 个后台任务\n\n${receiptSessionLinks(CURRENT, false)}`);
    expect(manager.stopSessionActivity).toHaveBeenCalledWith(CURRENT);
  });

  it('没有会话时只提示，不调用停止', async () => {
    const manager = makeManager();

    expect(await run(manager, '')).toBe('⚠️ 当前没有进行中的生成或后台任务');
    expect(manager.stopSessionActivity).not.toHaveBeenCalled();
  });

  it('会话空闲且没有任务时只提示，不冒充成功', async () => {
    const { value } = record('idle');
    const manager = makeManager({ current: value });

    expect(await run(manager, '')).toBe('⚠️ 当前没有进行中的生成或后台任务');
    expect(manager.stopSessionActivity).toHaveBeenCalledWith(CURRENT);
  });
});

describe('/stop <id>', () => {
  it('按 8 位短 id 中止指定会话，回执带标题与 id', async () => {
    const { value } = record('running', { sessionId: OTHER, title: '修登录' });
    const manager = makeManager({
      acquired: [value],
      outcome: { cancelled: true, jobs: 0 },
    });

    expect(await run(manager, '04de1556'))
      .toBe(`⛔ 已中止「修登录」 · s:04de1556\n\n${receiptSessionLinks(OTHER, false)}`);
    expect(manager.stopSessionActivity).toHaveBeenCalledWith(OTHER);
    // 目标命令只按目标 id 读记录，不碰当前指针，也不批量停止
    const recordCalls = (manager.getSessionRecord as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(recordCalls.every((call) => call[0] === OTHER)).toBe(true);
    expect(manager.stopAllActivity).not.toHaveBeenCalled();
  });

  it('中止生成并停止后台任务时一起回执', async () => {
    const { value } = record('running', { sessionId: OTHER, title: '修登录' });
    const manager = makeManager({
      acquired: [value],
      outcome: { cancelled: true, jobs: 2 },
    });

    expect(await run(manager, '04de1556'))
      .toBe(`⛔ 已中止「修登录」，并停止 2 个后台任务 · s:04de1556\n\n${receiptSessionLinks(OTHER, false)}`);
  });

  it('目标会话空闲但有后台任务时只停任务，回执带 id', async () => {
    const { value } = record('idle', { sessionId: OTHER });
    const manager = makeManager({
      acquired: [value],
      outcome: { cancelled: false, jobs: 3 },
    });

    expect(await run(manager, 's:' + OTHER))
      .toBe(`⛔ 已停止 3 个后台任务 · s:04de1556\n\n${receiptSessionLinks(OTHER, false)}`);
    expect(manager.stopSessionActivity).toHaveBeenCalledWith(OTHER);
  });

  it('目标会话没有可停的东西时只提示', async () => {
    const { value } = record('idle', { sessionId: OTHER });
    const manager = makeManager({ acquired: [value] });

    expect(await run(manager, '04de1556'))
      .toBe('⚠️ 没有进行中的生成或后台任务 · s:04de1556');
  });

  it('只在列表里、QQ 还没获取的会话先接回来再停，不切指针', async () => {
    const { value } = record('running', { sessionId: OTHER, title: '修登录' });
    const over = {
      acquired: [] as SessionRecord[],
      groups: [{ sessions: [{ id: OTHER, title: '修登录' }] }],
      outcome: { cancelled: true, jobs: 0 },
    };
    const manager = makeManager(over);
    (manager.switchSession as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      over.acquired.push(value);
      return { ok: true };
    });

    expect(await run(manager, '04de1556'))
      .toBe(`⛔ 已中止「修登录」 · s:04de1556\n\n${receiptSessionLinks(OTHER, false)}`);
    const switchCalls = (manager.switchSession as ReturnType<typeof vi.fn>).mock.calls;
    expect(switchCalls[0]?.[1]).toEqual({ openOnly: true });
    expect(manager.stopSessionActivity).toHaveBeenCalledWith(OTHER);
  });

  it('找不到目标时只回答原因，不停止任何会话', async () => {
    const { value } = record('running', { sessionId: OTHER });
    const manager = makeManager({ acquired: [value] });

    expect(await run(manager, 'deadbeef'))
      .toBe('⚠️ 没有匹配的会话: deadbeef');
    expect(manager.stopSessionActivity).not.toHaveBeenCalled();
  });

  it('太短的参数按 id 报错，不再回旧的用法行', async () => {
    const manager = makeManager({ acquired: [] });

    expect(await run(manager, 'now'))
      .toBe('⚠️ id 至少 4 位，列表里的 s: 短 id 直接可用');
    expect(manager.listWorkspaceGroups).toHaveBeenCalledWith();
  });
});

describe('/stop all', () => {
  it('批量中止，并用数量回执', async () => {
    const manager = makeManager({ allOutcome: { cancelled: ['session-a', 'session-b'], jobs: 0 } });

    expect(await run(manager, 'all')).toBe('⛔ 已中止 2 个会话');
    expect(manager.stopAllActivity).toHaveBeenCalledWith();
    expect(manager.getSessionRecord).not.toHaveBeenCalled();
  });

  it('生成与后台任务都有时一起回执', async () => {
    const manager = makeManager({
      allOutcome: { cancelled: ['session-a', 'session-b'], jobs: 3 },
    });

    expect(await run(manager, 'all'))
      .toBe('⛔ 已中止 2 个会话，停止 3 个后台任务');
  });

  it('只有后台任务时按任务数回执', async () => {
    const manager = makeManager({ allOutcome: { cancelled: [], jobs: 3 } });

    expect(await run(manager, 'all')).toBe('⛔ 已停止 3 个后台任务');
  });

  it('没有正在生成或运行的任务时提示，不冒充成功', async () => {
    const manager = makeManager();

    expect(await run(manager, 'all')).toBe('⚠️ 当前没有进行中的生成或后台任务');
    expect(manager.stopAllActivity).toHaveBeenCalledWith();
  });
});
