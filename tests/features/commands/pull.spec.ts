/**
 * /pull 命令：目标解析、四类结果与「冷会话先接回」的调用约定。
 *
 * manager 用替身；日志判定由 tests/features/session/pull.spec.ts 覆盖，出站回放由
 * transport 的测试覆盖，这里只看命令有没有把该做的事交出去。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { SessionManager, SessionRecord, WorkspaceGroup, WorkspaceSession } from '../../../src/features/session/index.ts';
import type { Logger } from '../../../src/types.ts';
import { pullCommand } from '../../../src/features/commands/pull.ts';
import { usageHint } from '../../../src/features/commands/args.ts';
import { matchSessionTarget, targetIdCandidate } from '../../../src/features/session/session-id.ts';
import type { PullSnapshot } from '../../../src/features/session/pull.ts';
import type { OutboundFeature } from '../../../src/features/outbound.ts';

const config = ConfigSchema({ appId: 'app', appSecret: 'secret' } as QQTermConfig);
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const TARGET = 'session-3f2a9b1c-1111-1111-1111-111111111111';
const CURRENT = 'session-9d2c4410-2222-2222-2222-222222222222';

function entry(over: Partial<WorkspaceSession> = {}): WorkspaceSession {
  return {
    id: TARGET,
    title: '目标会话',
    createdAt: 1,
    updatedAt: 1,
    current: false,
    live: true,
    running: false,
    liveJobs: 0,
    runningChildren: 0,
    isSeeded: false,
    archived: false,
    ...over,
  };
}

function groups(sessions: WorkspaceSession[] = [entry()]): WorkspaceGroup[] {
  return [{ id: 'ws', title: 'repo', path: '/repo', missing: false, sessions }];
}

function record(): SessionRecord {
  return { sessionId: TARGET, replyTarget: { scope: 'c2c', targetId: 'user1' } } as unknown as SessionRecord;
}

function snapshot(over: Partial<PullSnapshot> = {}): PullSnapshot {
  return { events: [], live: true, questions: [], ...over };
}

function makeManager(over: {
  current?: string;
  groups?: WorkspaceGroup[];
  snapshot?: PullSnapshot;
  record?: SessionRecord;
  open?: { ok: boolean; reason?: string; message?: string };
  approval?: { hasPending: () => boolean; replayPending: (sessionId: string) => void };
  question?: { hasPending: () => boolean; replayPending: (sessionId: string) => void };
  title?: string;
} = {}) {
  const manager = {
    currentSessionId: vi.fn(() => over.current),
    sessionTitle: vi.fn(() => over.title),
    listWorkspaceGroups: vi.fn(async () => over.groups ?? groups()),
    resolveSessionTarget: vi.fn(async (raw: string, options: { acceptUnlisted?: 'live' | 'any' } = {}) => {
      const entries = (await manager.listWorkspaceGroups()).flatMap((group) => group.sessions)
        .map((session) => ({ id: session.id, ...(session.title === undefined ? {} : { title: session.title }) }));
      const matched = matchSessionTarget(entries, raw);
      if (matched.ok) {
        return { ok: true as const, target: { sessionId: matched.entry.id, ...(matched.entry.title === undefined ? {} : { title: matched.entry.title }) } };
      }
      const candidate = targetIdCandidate(raw);
      if (options.acceptUnlisted !== undefined && candidate !== undefined && (options.acceptUnlisted === 'any' || entries.some((session) => session.id === candidate))) {
        return { ok: true as const, target: { sessionId: candidate } };
      }
      return { ok: false as const, error: matched.error };
    }),
    fillSessionTitles: vi.fn(async (entries: { id: string; title?: string }[]) => {
      const sessions = (await manager.listWorkspaceGroups()).flatMap((group) => group.sessions);
      for (const item of entries) {
        if (item.title !== undefined) continue;
        const title = sessions.find((session) => session.id === item.id)?.title;
        if (title !== undefined) item.title = title;
      }
    }),
    pullSnapshot: vi.fn(async () => over.snapshot),
    findBySessionId: vi.fn(() => over.record),
    switchSession: vi.fn(async () => over.open ?? { ok: true }),
    ensureSessionAttached: vi.fn(async (sessionId: string) => {
      const existing = manager.findBySessionId(sessionId);
      if (existing !== undefined) return { ok: true as const, record: existing };
      const switched = await manager.switchSession(sessionId, { openOnly: true });
      if (!switched.ok) {
        return { ok: false as const, reason: switched.reason ?? 'failed', ...(switched.message === undefined ? {} : { message: switched.message }) };
      }
      const attached = manager.findBySessionId(sessionId);
      if (attached === undefined) return { ok: false as const, reason: 'failed' as const, message: '会话没接回来' };
      return { ok: true as const, record: attached };
    }),
    replayApproval: vi.fn((sessionId: string) => {
      if (over.approval?.hasPending() !== true) return false;
      over.approval.replayPending(sessionId);
      return true;
    }),
    replayQuestion: vi.fn((sessionId: string) => {
      if (over.question?.hasPending() !== true) return false;
      over.question.replayPending(sessionId);
      return true;
    }),
  };
  return manager as unknown as SessionManager & typeof manager;
}

function makeCtx(raw: string): CommandContext {
  return { name: '', raw, text: '', senderId: 'user1' };
}

async function run(manager: SessionManager, raw: string, replay?: { replayDelivery: () => Promise<void> }) {
  const command = pullCommand({ manager, config, logger, replay: replay as unknown as Pick<OutboundFeature, 'replayDelivery'> });
  return command.handler(makeCtx(raw));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('/pull', () => {
  it('没有当前会话也没给目标时提示', async () => {
    const manager = makeManager();

    expect(await run(manager, '')).toBe(`⚠️ 当前没有会话${usageHint('pull')}`);
    expect(manager.pullSnapshot).not.toHaveBeenCalled();
  });

  it('只收一个会话', async () => {
    const manager = makeManager();

    expect(await run(manager, '#3f2a9b1c #9d2c4410')).toBe(`⚠️ 只能指定一个会话${usageHint('pull')}`);
  });

  it('短到不可能是 id 的目标回没有匹配', async () => {
    const manager = makeManager();

    expect(await run(manager, '#abc')).toBe('❌ 没有匹配的会话: #abc');
    expect(manager.pullSnapshot).not.toHaveBeenCalled();
  });

  it('不指定会话时拉当前会话；没有消息时带标题与短 id', async () => {
    const manager = makeManager({ current: CURRENT, snapshot: snapshot(), title: '当前会话' });

    expect(await run(manager, '')).toBe('⚠️ 没有消息 · 「当前会话」 · `#9d2c4410`');
    expect(manager.pullSnapshot).toHaveBeenCalledWith(CURRENT);
  });

  it('指定会话没有消息时用列表里的标题与短 id', async () => {
    const manager = makeManager({ snapshot: snapshot() });

    expect(await run(manager, '3f2a9b1c')).toBe('⚠️ 没有消息 · 「目标会话」 · `#3f2a9b1c`');
    expect(manager.pullSnapshot).toHaveBeenCalledWith(TARGET);
  });

  it('取不到标题时用兜底名，不只剩一个 id', async () => {
    const manager = makeManager({ current: CURRENT, snapshot: snapshot() });

    expect(await run(manager, '')).toBe('⚠️ 没有消息 · 「未命名会话」 · `#9d2c4410`');
  });

  it('读不到日志时如实回绝', async () => {
    const manager = makeManager({ current: CURRENT, snapshot: undefined });

    expect(await run(manager, '')).toBe('❌ 读不到会话日志');
  });

  it('指定会话走列表寻址，命中完整 id', async () => {
    const manager = makeManager({ snapshot: snapshot({ live: true, events: [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hi' }] } } }] }) });
    const replay = { replayDelivery: vi.fn(async () => {}) };

    await run(manager, '3f2a9b1c', replay);

    expect(manager.pullSnapshot).toHaveBeenCalledWith(TARGET);
  });

  it('消息连同交付文件交给同一条出站链', async () => {
    const manager = makeManager({
      current: CURRENT,
      record: record(),
      snapshot: snapshot({
        events: [
          { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '正文' }] } } },
          { seq: 2, type: 'deliverables/presented', data: { files: [{ path: '/repo/a.txt' }] } },
        ],
      }),
    });
    const replayDelivery = vi.fn(async () => {});

    const result = await run(manager, '', { replayDelivery });

    expect(replayDelivery).toHaveBeenCalledWith(record(), {
      content: [{ type: 'text', text: '正文' }],
      files: [{ path: '/repo/a.txt' }],
    });
    expect(result).toBeUndefined();
  });

  it('--count 按时间顺序回放最近多条消息', async () => {
    const manager = makeManager({
      current: CURRENT,
      record: record(),
      snapshot: snapshot({
        events: [
          { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第一条' }] } } },
          { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第二条' }] } } },
          { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第三条' }] } } },
        ],
      }),
    });
    const replayDelivery = vi.fn(async (..._args: unknown[]) => {});

    const result = await run(manager, '-n 2', { replayDelivery });

    expect(replayDelivery.mock.calls.map((call) => (call[1] as { content: unknown[] }).content)).toEqual([
      [{ type: 'text', text: '第二条' }],
      [{ type: 'text', text: '第三条' }],
    ]);
    expect(result).toBeUndefined();
  });

  it('条数写错时回用法，不读日志也不回放', async () => {
    const manager = makeManager({ current: CURRENT, record: record() });

    expect(await run(manager, '--count 0')).toBe(`⚠️ 回放条数要在 1–20 之间${usageHint('pull')}`);
    expect(await run(manager, '--count 21')).toBe(`⚠️ 回放条数要在 1–20 之间${usageHint('pull')}`);
    expect(await run(manager, '-n abc')).toBe(`⚠️ 回放条数要在 1–20 之间${usageHint('pull')}`);
    expect(await run(manager, '--count')).toBe(`⚠️ --count 后要跟条数${usageHint('pull')}`);
    expect(await run(manager, '--last 2')).toBe(`⚠️ 未知参数: --last${usageHint('pull')}`);
    expect(manager.pullSnapshot).not.toHaveBeenCalled();
  });

  it('待审批回放审批；通道没有这条记录时说明不在本进程', async () => {
    const asked = snapshot({ events: [{ seq: 1, type: 'turn/start', data: { turn: 1 } }, { seq: 2, type: 'approval/asked', data: { id: 'ap1' } }] });
    const absentReplay = vi.fn();
    const absent = makeManager({ current: CURRENT, record: record(), snapshot: asked, approval: { hasPending: () => false, replayPending: absentReplay } });
    expect(await run(absent, '')).toBe('❌ 这条审批不在本进程，无法回放');
    expect(absentReplay).not.toHaveBeenCalled();

    const sentReplay = vi.fn();
    const sent = makeManager({ current: CURRENT, record: record(), snapshot: asked, approval: { hasPending: () => true, replayPending: sentReplay } });
    expect(await run(sent, '')).toBeUndefined();
    expect(sentReplay).toHaveBeenCalledWith(CURRENT);
  });

  it('待回答回放问题；通道没有这条记录时说明不在本进程', async () => {
    const asked = snapshot({
      events: [{ seq: 1, type: 'turn/start', data: { turn: 1 } }],
      questions: [{ callId: 'q1', questions: [{}] }],
    });
    const absentReplay = vi.fn();
    const absent = makeManager({ current: CURRENT, record: record(), snapshot: asked, question: { hasPending: () => false, replayPending: absentReplay } });
    expect(await run(absent, '')).toBe('❌ 这个问题不在本进程，无法回放');
    expect(absentReplay).not.toHaveBeenCalled();

    const sentReplay = vi.fn();
    const sent = makeManager({ current: CURRENT, record: record(), snapshot: asked, question: { hasPending: () => true, replayPending: sentReplay } });
    expect(await run(sent, '')).toBeUndefined();
    expect(sentReplay).toHaveBeenCalledWith(CURRENT);
  });

  it('没有出站通道时不假装回放成功', async () => {
    const manager = makeManager({
      current: CURRENT,
      record: record(),
      snapshot: snapshot({ events: [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '正文' }] } } }] }),
    });

    expect(await run(manager, '')).toBe('❌ 回放失败：出站通道不可用');
  });

  it('冷会话先接回已获取集合，不切指针', async () => {
    const manager = makeManager({
      current: CURRENT,
      snapshot: snapshot({ events: [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '正文' }] } } }] }),
      open: { ok: true },
    });
    manager.findBySessionId = vi.fn().mockReturnValueOnce(undefined).mockReturnValue(record());
    const replayDelivery = vi.fn(async () => {});

    const result = await run(manager, TARGET, { replayDelivery });

    expect(manager.switchSession).toHaveBeenCalledWith(TARGET, { openOnly: true });
    expect(replayDelivery).toHaveBeenCalled();
    expect(result).toBeUndefined();
  });

  it('接不回来时按原因回绝，不回放', async () => {
    const base = {
      current: CURRENT,
      snapshot: snapshot({ events: [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '正文' }] } } }] }),
    };
    const replayDelivery = vi.fn(async () => {});

    expect(await run(makeManager({ ...base, open: { ok: false, reason: 'locked' } }), TARGET, { replayDelivery })).toBe('❌ 回放失败：会话被占用');
    expect(await run(makeManager({ ...base, open: { ok: false, reason: 'archived' } }), TARGET, { replayDelivery })).toBe('❌ 会话已归档');
    expect(await run(makeManager({ ...base, open: { ok: false, reason: 'not-found' } }), TARGET, { replayDelivery })).toBe('❌ 回放失败：会话不存在');
    expect(replayDelivery).not.toHaveBeenCalled();
  });
});
