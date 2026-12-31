/**
 * /steer：把仍在排队的 prompt 改成插话（下一步消费），不改指针、不中止生成。
 *
 * manager 用替身，只验证目标解析、队列状态分支与文案；updateQueue 的真实调用
 * 由 host/adapter.spec.ts 覆盖。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { SessionManager, SessionRecord } from '../../../src/features/session/index.ts';
import type { Logger } from '../../../src/types.ts';
import { steerCommand } from '../../../src/features/commands/misc.ts';
import { usageHint } from '../../../src/features/commands/args.ts';
import { matchSessionTarget } from '../../../src/features/session/session-id.ts';
import { buildCommandRegistry } from '../../../src/features/commands/index.ts';
import { receiptSessionLinks } from '../../../src/features/session-source.ts';

const state = vi.hoisted(() => ({ sent: [] as string[] }));

const sendText = async (content: string, _ttlMs?: number): Promise<void> => {
  state.sent.push(content);
};

const config = ConfigSchema({ appId: 'app', appSecret: 'secret' } as QQTermConfig);
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const CURRENT = 'session-9d2c4410-2222-2222-2222-222222222222';
const OTHER = 'session-04de1556-8c54-4b78-93e1-5714e079fca6';

interface RecordOptions {
  status?: 'idle' | 'running';
  nextTurn?: string[];
  nextStep?: string[];
  title?: string;
}

function record(sessionId: string, options: RecordOptions = {}) {
  const events = options.title === undefined
    ? []
    : [{ type: 'session/title', data: { title: options.title } }];
  return {
    sessionId,
    agent: {
      status: options.status ?? 'running',
      cancel: vi.fn(),
      session: { id: sessionId, readEvents: async () => events },
      inbox: {
        nextTurn: (options.nextTurn ?? []).map((id) => ({ id })),
        nextStep: (options.nextStep ?? []).map((id) => ({ id })),
      },
    },
  } as unknown as SessionRecord;
}

type SteerResult = Awaited<ReturnType<SessionManager['steerQueued']>>;

function makeManager(over: {
  current?: SessionRecord;
  acquired?: SessionRecord[];
  steer?: SteerResult;
  groups?: unknown[];
} = {}) {
  const manager = {
    resolveSessionTarget: vi.fn(async (raw: string) => {
      const entries = (await manager.listWorkspaceGroups())
        .flatMap((group) => (group as { sessions?: { id: string; title?: string }[] }).sessions ?? [])
        .map((session) => ({ id: session.id, ...(session.title === undefined ? {} : { title: session.title }) }));
      const matched = matchSessionTarget(entries, raw);
      if (!matched.ok) return { ok: false as const, error: matched.error };
      return { ok: true as const, target: { sessionId: matched.entry.id, ...(matched.entry.title === undefined ? {} : { title: matched.entry.title }) } };
    }),
    openSessionTarget: vi.fn(async (raw: string) => {
      const resolved = await manager.resolveSessionTarget(raw);
      if (!resolved.ok) return { ok: false as const, stage: 'resolve' as const, error: resolved.error };
      const { target } = resolved;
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
    getSessionRecord: vi.fn((sessionId?: string) => sessionId === undefined
      ? over.current
      : [...(over.acquired ?? []), ...(over.current ? [over.current] : [])]
        .find((record) => record.sessionId === sessionId)),
    currentSessionId: vi.fn(() => over.current?.sessionId),
    listAcquiredSessions: vi.fn(() => over.acquired ?? []),
    steerQueued: vi.fn(async () => over.steer ?? { ok: true as const }),
    isCurrentSession: vi.fn((id: string) => over.current?.sessionId === id),
    sessionTitle: vi.fn(async (id: string) => {
      const matched = [...(over.acquired ?? []), ...(over.current ? [over.current] : [])]
        .find((record) => record.sessionId === id);
      const events = (await matched?.agent.session.readEvents()) ?? [];
      const last = [...events].reverse().find((event) => event.type === 'session/title');
      return typeof last?.data?.title === 'string' ? last.data.title : undefined;
    }),
    canMutateQueue: vi.fn(() => true),
    sessionReferencesAvailable: vi.fn(() => false),
    listWorkspaceGroups: vi.fn(async () => over.groups
      ?? [{ sessions: (over.acquired ?? []).map((record) => ({ id: record.sessionId })) }]),
    switchSession: vi.fn(async () => ({ ok: true as const })),
  };
  return manager as unknown as SessionManager & typeof manager;
}

function makeCtx(raw: string): CommandContext {
  return { name: 'steer', raw, text: '' };
}

async function run(manager: SessionManager, raw = ''): Promise<string> {
  state.sent.length = 0;
  const command = steerCommand({ manager, config, logger, sendText });
  const result = await command.handler(makeCtx(raw));
  return typeof result === 'string' ? result : state.sent.at(-1) ?? '';
}

beforeEach(() => {
  vi.clearAllMocks();
  state.sent.length = 0;
});

describe('/steer 命令声明', () => {
  it('可见、不限作用域，帮助里能查到', () => {
    const command = steerCommand({ manager: makeManager(), config, logger, sendText });
    expect(command.name).toBe('steer');
    expect(command.usage).toContain('/steer <id> <消息id>');
  });

  it('始终注册，可见性随能力翻转现查（不固化构造期的缺失）', () => {
    let canMutateQueue = false;
    const manager = {
      canMutateQueue: vi.fn(() => canMutateQueue),
      presetsAvailable: vi.fn(() => true),
      worktreesAvailable: vi.fn(() => true),
      teamsAvailable: vi.fn(() => true),
      } as unknown as SessionManager;
    const commands = buildCommandRegistry({ manager, config, logger });
    const namesOf = (list: readonly { name: string | readonly string[] }[]): string[] =>
      list.flatMap((command) => (Array.isArray(command.name) ? command.name : [command.name]));

    expect(namesOf(commands.all)).toContain('steer');
    expect(namesOf(commands.visible())).not.toContain('steer');
    canMutateQueue = true;
    expect(namesOf(commands.visible())).toContain('steer');
  });

  it('能力翻转为不可用后按未知指令回绝，不调用宿主', async () => {
    const manager = makeManager({ current: record(CURRENT, { nextTurn: ['m-1'] }) });
    (manager.canMutateQueue as ReturnType<typeof vi.fn>).mockReturnValue(false);

    expect(await run(manager)).toBe(
      '⚠️ 没有 `/steer` 这个指令。\n如果只是普通文本，去掉开头的 `/` 再发；全部指令见 `/help`。',
    );
    expect(manager.steerQueued).not.toHaveBeenCalled();
  });
});

describe('/steer 当前会话', () => {
  it('省略消息 id 时插话最近一条排队消息', async () => {
    const current = record(CURRENT, { nextTurn: ['m-1', 'm-2'] });
    const manager = makeManager({ current });

    expect(await run(manager))
      .toBe(`✅ 已插话 · \`s:9d2c4410\`\n\n${receiptSessionLinks(CURRENT, false)}`);
    expect(manager.steerQueued).toHaveBeenCalledWith(CURRENT, 'm-2');
    expect(current.agent.cancel).not.toHaveBeenCalled();
  });

  it('没有排队消息时只提示，不调用宿主', async () => {
    const current = record(CURRENT);
    const manager = makeManager({ current });

    expect(await run(manager)).toBe('⚠️ 没有排队消息 · s:9d2c4410');
    expect(manager.steerQueued).not.toHaveBeenCalled();
  });

  it('新会话没有排队消息时只回答没有消息', async () => {
    const manager = makeManager();

    expect(await run(manager)).toBe('⚠️ 新会话没有排队消息');
    expect(manager.steerQueued).not.toHaveBeenCalled();
  });

  it('指针还在但没有记录时按新会话回复', async () => {
    const manager = makeManager();
    (manager.currentSessionId as ReturnType<typeof vi.fn>).mockReturnValue(CURRENT);

    expect(await run(manager)).toBe('⚠️ 新会话没有排队消息');
    expect(manager.steerQueued).not.toHaveBeenCalled();
  });

  it('回合已结束但消息还排着：如实说会继续发送，不调用宿主', async () => {
    const current = record(CURRENT, { status: 'idle', nextTurn: ['m-1'] });
    const manager = makeManager({ current });

    expect(await run(manager)).toBe('⚠️ 本轮已结束 · 排队消息会继续发送');
    expect(manager.steerQueued).not.toHaveBeenCalled();
  });
});

describe('/steer 指定会话与消息', () => {
  it('按短 id 插话别的已获取会话，回执带标题与 id', async () => {
    const current = record(CURRENT);
    const other = record(OTHER, { nextTurn: ['m-1'], title: '修登录' });
    const manager = makeManager({ current, acquired: [other] });

    expect(await run(manager, '04de1556'))
      .toBe(`✅ 已插话 · 「修登录」 · \`s:04de1556\`\n\n${receiptSessionLinks(OTHER, false)}`);
    expect(manager.steerQueued).toHaveBeenCalledWith(OTHER, 'm-1');
    expect(manager.isCurrentSession).not.toHaveBeenCalled();
  });

  it('给消息 id 时只插那一条，不取最近的', async () => {
    const other = record(OTHER, { nextTurn: ['m-1', 'm-2'] });
    const manager = makeManager({ acquired: [other] });

    expect(await run(manager, 's:04de1556 m-1'))
      .toBe(`✅ 已插话 · \`s:04de1556\`\n\n${receiptSessionLinks(OTHER, false)}`);
    expect(manager.steerQueued).toHaveBeenCalledWith(OTHER, 'm-1');
  });

  it('消息已经在下一步：回已经插话，不重复提交', async () => {
    const other = record(OTHER, { nextTurn: [], nextStep: ['m-1'] });
    const manager = makeManager({ acquired: [other] });

    expect(await run(manager, 's:04de1556 m-1')).toBe('✅ 已经插话 · s:04de1556');
    expect(manager.steerQueued).not.toHaveBeenCalled();
  });

  it('消息既不在 next-turn 也不在 next-step：回已不在队列', async () => {
    const other = record(OTHER, { nextTurn: [] });
    const manager = makeManager({ acquired: [other] });

    expect(await run(manager, 's:04de1556 m-9')).toBe('⚠️ 这条消息已不在队列');
    expect(manager.steerQueued).not.toHaveBeenCalled();
  });

  it('只在列表里、QQ 还没获取的会话先接回来再插话，不切指针', async () => {
    const other = record(OTHER, { nextTurn: ['m-1'], title: '修登录' });
    const over = {
      acquired: [] as SessionRecord[],
      groups: [{ sessions: [{ id: OTHER, title: '修登录' }] }],
    };
    const manager = makeManager(over);
    (manager.switchSession as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      over.acquired.push(other);
      return { ok: true };
    });

    expect(await run(manager, '04de1556'))
      .toBe(`✅ 已插话 · 「修登录」 · \`s:04de1556\`\n\n${receiptSessionLinks(OTHER, false)}`);
    const switchCalls = (manager.switchSession as ReturnType<typeof vi.fn>).mock.calls;
    expect(switchCalls[0]?.[1]).toEqual({ openOnly: true });
    expect(manager.steerQueued).toHaveBeenCalledWith(OTHER, 'm-1');
  });

  it('找不到目标时只回答原因', async () => {
    const manager = makeManager({ acquired: [record(OTHER)] });

    expect(await run(manager, 'deadbeef'))
      .toBe('⚠️ 没有匹配的会话: deadbeef');
    expect(manager.steerQueued).not.toHaveBeenCalled();
  });
});

describe('/steer 宿主结果', () => {
  it('消息已被消费：回已不在队列', async () => {
    const current = record(CURRENT, { nextTurn: ['m-1'] });
    const manager = makeManager({ current, steer: { ok: false, reason: 'not-found' } });

    expect(await run(manager)).toBe('⚠️ 这条消息已不在队列');
  });

  it('回合不再接受插话：回已结束并说明排队消息会继续发送', async () => {
    const current = record(CURRENT, { nextTurn: ['m-1'] });
    const manager = makeManager({ current, steer: { ok: false, reason: 'steer-unavailable' } });

    expect(await run(manager)).toBe('⚠️ 本轮已结束 · 排队消息会继续发送');
  });

  it('其它失败：给原因与下一步，不冒充成功', async () => {
    const current = record(CURRENT, { nextTurn: ['m-1'] });
    const manager = makeManager({ current, steer: { ok: false, reason: 'failed', message: 'boom' } });

    expect(await run(manager)).toBe('❌ 插话失败');
  });
});

describe('/steer 参数', () => {
  it('参数过多时给用法', async () => {
    const manager = makeManager({ current: record(CURRENT) });

    expect(await run(manager, 'a b c')).toBe(`⚠️ 参数过多${usageHint('steer')}`);
  });

  it('认不出的参数交给统一解析器，不静默忽略', async () => {
    const manager = makeManager({ current: record(CURRENT) });

    const text = await run(manager, '--now');
    expect(text).toContain('未知参数');
    expect(text).toContain('/help steer');
    expect(manager.steerQueued).not.toHaveBeenCalled();
  });
});
