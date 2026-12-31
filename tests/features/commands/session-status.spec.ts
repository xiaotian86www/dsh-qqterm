/**
 * /status 命令：会话状态的展示字段
 *
 * manager 用替身，只验证「状态 → 文案」这条链路；宿主交互由 session-admin.spec.ts
 * 覆盖，计费口径由 /cost 负责。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { PendingUserAction, SessionManager, SessionTurnProgress } from '../../../src/features/session/index.ts';
import type { Logger } from '../../../src/types.ts';
import { sessionStatusCommand } from '../../../src/features/commands/session-status.ts';
import { usageHint } from '../../../src/features/commands/args.ts';
import { matchSessionTarget } from '../../../src/features/session/session-id.ts';

const state = vi.hoisted(() => ({ sent: [] as string[] }));

const sendText = async (content: string, _ttlMs?: number): Promise<void> => {
  state.sent.push(content);
};

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const config = ConfigSchema({ appId: 'app', appSecret: 'secret' } as QQTermConfig);

const SESSION_ID = 'session-9d2c4410-1111-1111-1111-111111111111';

interface StubOptions {
  active?: boolean;
  /** 生成状态（默认空闲） */
  agentStatus?: 'idle' | 'running';
  /** 会话日志里的标题（默认没有，模拟宿主还没生成标题） */
  title?: string;
  context?: { used?: number; window?: number };
  workspace?: { title: string; path: string; missing: boolean; shortId?: string; branch?: string } | undefined;
  /** 会话所在工作树（默认没有） */
  worktree?: { branch: string; baseCommit: string; path: string } | undefined;
  /** 会话团队模式（默认没有：投影缺失，该行不出现） */
  team?: boolean;
  /** 会话还没建时的团队意图（默认没有） */
  pendingTeam?: boolean;
  /** 会话还没建时的工作树开关（默认没有） */
  pendingWorktree?: boolean;
  /** 有跨会话引用服务（默认没有：底部不出现引用入口） */
  referenceable?: boolean;
  /** 思考强度视图：默认支持 high、未显式设置 */
  effort?: { options?: Array<{ id: string; name: string }>; current?: { id: string; name: string }; defaulted: boolean };
  /** 生效 preset（没有会话时是部署默认值） */
  preset?: string;
  /** 生效权限预设（没有会话时是部署默认值） */
  permission?: string;
  /** 生成中的现场（默认没有进度事件） */
  progress?: SessionTurnProgress;
  /** 会话名下仍在跑的后台任务数（默认没有） */
  liveJobs?: number;
  /** 仍在生成的子会话数（默认没有） */
  runningChildren?: number;
  /** 正在等用户处理的卡片（默认没有） */
  pendingUserAction?: PendingUserAction;
}

function makeManager(options: StubOptions = {}) {
  const active = options.active ?? true;
  const events = options.title === undefined
    ? []
    : [{ type: 'session/title', data: { title: options.title } }];
  const record = active
    ? {
      sessionId: SESSION_ID,
      agent: {
        status: options.agentStatus ?? 'idle',
        session: { readEvents: async () => events },
      },
    }
    : undefined;

  let lookupRecord: (id?: string) => { agent?: { status?: string; session?: { readEvents?: () => Promise<unknown[]> } } } | undefined = () => undefined;
  const manager = {
    sessionReferencesAvailable: vi.fn(() => options.referenceable ?? false),
    isRunningSession: vi.fn((id: string) => lookupRecord(id)?.agent?.status === 'running'),
    sessionTitle: vi.fn(async (id: string) => {
      const events = (await lookupRecord(id)?.agent?.session?.readEvents?.()) ?? [];
      const titleEvent = [...events].reverse().find((event) => (event as { type?: string }).type === 'session/title') as { data?: { title?: string } } | undefined;
      return titleEvent?.data?.title;
    }),
    getStatus: vi.fn((sessionId?: string) => {
      const found = lookupRecord(sessionId);
      return {
        active: found !== undefined,
        sessionId: found?.sessionId,
        provider: 'deepseek',
        model: 'deepseek-v4',
        preset: found === undefined ? undefined : 'default',
      };
    }),
    getSessionRecord: vi.fn(() => record),
    getEffectiveModel: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-v4' })),
    listAcquiredSessions: vi.fn(() => (active ? [record] : [])),
    isCurrentSession: vi.fn(() => active),
    getContextUsage: vi.fn(async () => options.context ?? {}),
    getTurnProgress: vi.fn(async () => options.progress),
    liveJobCount: vi.fn(() => options.liveJobs ?? 0),
    runningChildCount: vi.fn(async () => options.runningChildren ?? 0),
    pendingUserAction: vi.fn(() => options.pendingUserAction),
    getEffortView: vi.fn(async () => options.effort ?? {
      options: [{ id: 'high', name: 'High' }],
      current: { id: 'high', name: 'High' },
      defaulted: true,
    }),
    getEffectivePreset: vi.fn(() => options.preset ?? 'default'),
    getPermissionPreset: vi.fn(() => options.permission ?? 'workspace-write'),
    listPermissionPresets: vi.fn(() => [{ id: 'workspace-write', name: '工作区内修改' }]),
    chatWorkspaceInfo: vi.fn(async () => ('workspace' in options
      ? options.workspace
      : { title: 'repo', path: 'D:\\repo', missing: false, shortId: 'w:a1b2c3d4', branch: 'main' })),
    worktreeOf: vi.fn(() => options.worktree),
    teamEnabled: vi.fn(() => options.team),
    pendingTeamEnabled: vi.fn(() => options.pendingTeam ?? false),
    pendingWorktreeEnabled: vi.fn(() => options.pendingWorktree ?? false),
    // 列表清单与已获取集合同源：用例要造冷会话时覆写这两个替身
    listWorkspaceGroups: vi.fn(async () => [{
      id: 'ws',
      title: 'repo',
      path: 'D:\\repo',
      missing: false,
      sessions: (manager.listAcquiredSessions() as Array<{ sessionId: string; agent?: { status?: string } }>)
        .map((acquired) => ({
          id: acquired.sessionId,
          createdAt: 0,
          updatedAt: 0,
          current: false,
          live: true,
          running: acquired.agent?.status === 'running',
        })),
    }]),
    resolveSessionTarget: vi.fn(async (raw: string) => {
      const entries = (await manager.listWorkspaceGroups())
        .flatMap((group) => group.sessions)
        .map((session) => ({ id: session.id, ...(session.title === undefined ? {} : { title: session.title }) }));
      const matched = matchSessionTarget(entries, raw);
      if (!matched.ok) return { ok: false as const, error: matched.error };
      return { ok: true as const, target: { sessionId: matched.entry.id, ...(matched.entry.title === undefined ? {} : { title: matched.entry.title }) } };
    }),
    openSessionTarget: vi.fn(async (raw: string) => {
      const resolved = await manager.resolveSessionTarget(raw);
      if (!resolved.ok) return { ok: false as const, stage: 'resolve' as const, error: resolved.error };
      const { target } = resolved;
      let found = manager.getSessionRecord(target.sessionId);
      if (found === undefined) {
        const switched = await manager.switchSession(target.sessionId, { openOnly: true });
        if (!switched.ok) {
          return { ok: false as const, stage: 'open' as const, target, reason: switched.reason ?? 'failed', ...(switched.message === undefined ? {} : { message: switched.message }) };
        }
        found = manager.getSessionRecord(target.sessionId);
      }
      if (found === undefined) return { ok: false as const, stage: 'open' as const, target, reason: 'failed' as const, message: '会话没接回来' };
      return { ok: true as const, target, record: found };
    }),
    switchSession: vi.fn(async () => ({ ok: true })),
  } as unknown as SessionManager;
  lookupRecord = (id?: string) => (manager.getSessionRecord as unknown as (id?: string) => { agent?: { status?: string; session?: { readEvents?: () => Promise<unknown[]> } } } | undefined)(id);
  return manager;
}

function makeCtx(raw = ''): CommandContext {
  return { name: '', raw, text: '' };
}

/** 跑一次命令，返回回执文本 */
async function run(
  manager: SessionManager,
  cfg: QQTermConfig = config,
  raw = '',
): Promise<string> {
  state.sent.length = 0;
  const command = sessionStatusCommand({ manager, config: cfg, logger, sendText });
  const result = await command.handler(makeCtx(raw));
  if (typeof result === 'string') return result;
  return state.sent.at(-1) ?? '';
}

beforeEach(() => {
  state.sent.length = 0;
});

describe('/status 命令声明', () => {
  it('私聊可用', () => {
    const command = sessionStatusCommand({ manager: makeManager(), config, logger, sendText });
    expect(command.name).toBe('status');
  });

  it('用法页说明可以带会话 id', () => {
    const command = sessionStatusCommand({ manager: makeManager(), config, logger, sendText });
    expect(command.usage).toContain('/status <id>');
  });
});

describe('/status（有会话）', () => {
  it('给出会话标题、短 id、工作区、模型与 preset', async () => {
    const text = await run(makeManager({ title: '修登录' }));
    expect(text).toContain('### 📊 会话状态');
    expect(text).toContain('**会话**: 「修登录」 · `s:9d2c4410`');
    expect(text).toContain('**状态**: 空闲');
    expect(text).toContain('**工作区**: repo · `w:a1b2c3d4` · `D:\\repo` (`main`)');
    expect(text).toContain('**模型**: deepseek/deepseek-v4（高）');
    expect(text).not.toContain('**思考强度**');
    expect(text).toContain('**Preset**: default');
    expect(text).toContain('**权限**: 工作区内修改 (workspace-write)');
  });

  it('会话在工作树里时多给一行树路径与分支', async () => {
    const text = await run(makeManager({
      worktree: {
        branch: 'dsh-1a2b3c4d-9f0e',
        baseCommit: '6b1f02c0ffee',
        path: 'D:\\repo\\.agents\\worktrees\\dsh-1a2b3c4d-9f0e',
      },
    }));
    expect(text).toContain(
      '**工作树**: `D:\\repo\\.agents\\worktrees\\dsh-1a2b3c4d-9f0e` (`dsh-1a2b3c4d-9f0e`)',
    );
    // 树会话只显示树的分支：工作区行不再重复主仓库的分支
    expect(text).toContain('**工作区**: repo · `w:a1b2c3d4` · `D:\\repo`');
    expect(text).not.toContain('`D:\\repo` (`main`)');
  });

  it('团队模式开着时给一行「开」', async () => {
    expect(await run(makeManager({ team: true }))).toContain('**团队**: 开');
  });

  it('团队模式关着时给一行「关」', async () => {
    expect(await run(makeManager({ team: false }))).toContain('**团队**: 关');
  });

  it('没有团队投影时不出现团队行', async () => {
    const text = await run(makeManager());
    expect(text).not.toContain('**团队**');
  });

  it('没有工作树的会话不出现这一行', async () => {
    const text = await run(makeManager());
    expect(text).not.toContain('**工作树**');
  });

  it('模型不支持思考时模型行不带思考强度', async () => {
    const text = await run(makeManager({ effort: { defaulted: true } }));
    expect(text).toContain('**模型**: deepseek/deepseek-v4');
    expect(text).not.toContain('（');
    expect(text).not.toContain('**思考强度**');
  });

  it('宿主还没生成标题时只给短 id，不写「未命名会话」', async () => {
    const text = await run(makeManager());
    expect(text).toContain('**会话**: `s:9d2c4410`');
    expect(text).toContain('**状态**: 空闲');
    expect(text).not.toContain('未命名会话');
  });

  it('空标题按没有标题处理', async () => {
    const text = await run(makeManager({ title: '   ' }));
    expect(text).toContain('**会话**: `s:9d2c4410`');
    expect(text).toContain('**状态**: 空闲');
  });

  it('标题过长时截断，不撑破一行', async () => {
    const text = await run(makeManager({ title: '标'.repeat(25) }));
    expect(text).toContain(`**会话**: 「${'标'.repeat(20)}…」`);
  });

  it('生成中与空闲都收在状态一行里', async () => {
    const running = await run(makeManager({ agentStatus: 'running' }));
    expect(running).toContain('**状态**: ⚡ 生成中');
    expect(running).not.toContain('**会话**: `s:9d2c4410` · 生成中');
    const idle = await run(makeManager({ agentStatus: 'idle' }));
    expect(idle).toContain('**状态**: 空闲');
    expect(idle).not.toContain('**会话**: `s:9d2c4410` · 空闲');
  });

  it.each([
    ['question', '等待回答'],
    ['approval', '等待审批'],
  ] as const)('卡片等待用户处理（%s）时写等待，不写生成中', async (action, label) => {
    const text = await run(makeManager({
      agentStatus: 'running',
      pendingUserAction: action,
      progress: { step: 3, elapsedMs: 5000, waiting: 'model' },
    }));
    expect(text).toContain(`**状态**: ⏳ ${label}`);
    expect(text).not.toContain('⚡');
    expect(text).not.toContain('生成中');
    expect(text).not.toContain('**重试**');
  });

  it('等用户处理时仍附上后台任务与子会话数', async () => {
    const text = await run(makeManager({ pendingUserAction: 'approval', liveJobs: 1, runningChildren: 2 }));
    expect(text).toContain('**状态**: ⏳ 等待审批（后台任务 1 个正在运行、子会话 2 个正在生成）');
    expect(text).not.toContain('⚡');
  });

  it('空闲但后台任务还在跑时显示等待任务，不再写「空闲」', async () => {
    const text = await run(makeManager({ agentStatus: 'idle', liveJobs: 2 }));
    expect(text).toContain('**状态**: ⏳ 等待 2 个后台任务结束');
    expect(text).not.toContain('**状态**: 空闲');
    expect(text).not.toContain('**后台任务**:');
    expect(text).toContain('<qqbot-cmd-input text="/stop s:9d2c4410" show="停止"/>');
  });

  it('空闲但子会话在生成时显示等待子会话，不再写「空闲」', async () => {
    const text = await run(makeManager({ agentStatus: 'idle', runningChildren: 1 }));
    expect(text).toContain('**状态**: ⏳ 等待 1 个子会话结束');
    expect(text).not.toContain('**状态**: 空闲');
  });

  it('后台任务与子会话同时在跑时一并写进等待状态', async () => {
    const text = await run(makeManager({ agentStatus: 'idle', liveJobs: 2, runningChildren: 1 }));
    expect(text).toContain('**状态**: ⏳ 等待 2 个后台任务、1 个子会话结束');
    expect(text).not.toContain('**状态**: 空闲');
  });

 it('生成中与后台任务同时在跑时生成优先，仍给任务数', async () => {
   const text = await run(makeManager({ agentStatus: 'running', liveJobs: 1 }));
   expect(text).toContain('**状态**: ⚡ 生成中（后台任务 1 个正在运行）');
   expect(text).toContain('<qqbot-cmd-input text="/stop s:9d2c4410" show="停止"/>');
   expect(text).not.toContain('**后台任务**:');
 });

  it('生成中时把子会话数并入状态值', async () => {
    const text = await run(makeManager({ agentStatus: 'running', runningChildren: 2 }));
    expect(text).toContain('**状态**: ⚡ 生成中（子会话 2 个正在生成）');
    expect(text).not.toContain('**子会话**:');
  });

  it('生成中且后台任务与子会话同时在跑时两项都并进状态值', async () => {
    const text = await run(makeManager({ agentStatus: 'running', liveJobs: 1, runningChildren: 2 }));
    expect(text).toContain('**状态**: ⚡ 生成中（后台任务 1 个正在运行、子会话 2 个正在生成）');
  });

 it('没有后台任务时状态行不带后缀', async () => {
    const text = await run(makeManager());
    expect(text).toContain('**状态**: 空闲');
    expect(text).not.toContain('后台任务');
  });

  it('上下文给出占用 / 窗口 / 百分比 / 剩余', async () => {
    const text = await run(makeManager({ context: { used: 12_345, window: 200_000 } }));
    expect(text).toContain('**上下文**: 12,345 / 200,000（6.2%，剩 187,655）');
  });

  it('只有占用量时说明窗口未上报', async () => {
    const text = await run(makeManager({ context: { used: 12_345 } }));
    expect(text).toContain('**上下文**: 12,345（窗口未上报）');
  });

  it('只有窗口时说明还没有请求', async () => {
    const text = await run(makeManager({ context: { window: 200_000 } }));
    expect(text).toContain('**上下文**: 窗口 200,000（还没有请求）');
  });

  it('两个数都没有时不显示上下文行', async () => {
    expect(await run(makeManager({ context: {} }))).not.toContain('上下文');
  });

  it('目录已不存在时明确告警', async () => {
    const text = await run(makeManager({ workspace: { title: 'gone', path: 'D:\\gone', missing: true } }));
    expect(text).toContain('⚠️ 目录已不存在');
  });

  it('读不到工作区时不影响其它字段', async () => {
    const text = await run(makeManager({ workspace: undefined }));
    expect(text).not.toContain('**工作区**:');
    expect(text).toContain('**模型**: deepseek/deepseek-v4');
  });

  it('工作区没有名字时只显示路径，不重复末段目录名', async () => {
    const text = await run(makeManager({ workspace: { title: '', path: 'D:\\repo', missing: false } }));
    expect(text).toContain('**工作区**: `D:\\repo`');
    expect(text).not.toContain('repo ·');
  });

  it('工作区有短 id 时一并显示，未命名也不省略', async () => {
    const text = await run(makeManager({ workspace: { title: '', path: 'D:\\repo', missing: false, shortId: 'w:a1b2c3d4' } }));
    expect(text).toContain('**工作区**: `w:a1b2c3d4` · `D:\\repo`');
  });

  it('工作区不是 Git 仓库时不显示分支', async () => {
    const text = await run(makeManager({ workspace: { title: 'repo', path: 'D:\\repo', missing: false } }));
    expect(text).toContain('**工作区**: repo · `D:\\repo`');
    expect(text).not.toContain('`D:\\repo` (`');
  });

  it('生成中依次给步数、总时长与正在执行的工具', async () => {
    const text = await run(makeManager({
      agentStatus: 'running',
      progress: {
        elapsedMs: 130_000,
        step: 3,
        waiting: 'tool',
        waitingSince: Date.now() - 12_000,
        toolName: 'read',
      },
    }));
    expect(text).toContain('**状态**: ⚡ 第 3 步 · 共 2m10s · 正在 `read`');
    expect(text).not.toContain('**本轮**');
    expect(text).not.toContain('**进度**');
  });

  it('等待模型响应时给重试退避', async () => {
    const text = await run(makeManager({
      agentStatus: 'running',
      progress: {
        elapsedMs: 45_000,
        waiting: 'model',
        waitingSince: Date.now() - 45_000,
        retry: { attempt: 2, delayMs: 10_000, since: Date.now() },
      },
    }));
    expect(text).toContain('**状态**: ⚡ 共 45s · 等待模型响应');
    expect(text).toContain('**重试**: 第 2 次 · ');
    expect(text).toContain('后重发');
  });

  it('空闲时不展示生成中的现场', async () => {
    const text = await run(makeManager({
      progress: { elapsedMs: 1000, step: 1, waiting: 'model', waitingSince: Date.now() },
    }));
    expect(text).toContain('**状态**: 空闲');
    expect(text).not.toContain('第 1 步');
    expect(text).not.toContain('等待模型响应');
  });

  it('生成中但没有进度事件时只写「⚡ 生成中」', async () => {
    const text = await run(makeManager({ agentStatus: 'running' }));
    expect(text).toContain('**状态**: ⚡ 生成中\n');
    expect(text).not.toContain('**本轮**');
    expect(text).not.toContain('**进度**');
  });

  it('生成中给可点击的 /stop 入口', async () => {
    const text = await run(makeManager({ agentStatus: 'running' }));
    expect(text).toContain('<qqbot-cmd-input text="/stop s:9d2c4410" show="停止"/>');
    expect(text.trimEnd().endsWith('/>')).toBe(true);
  });

  it('空闲时底部同样给状态入口，点一下重看同一张卡', async () => {
    const text = await run(makeManager());
    expect(text).toContain('<qqbot-cmd-input text="/status s:9d2c4410" show="状态"/>');
    expect(text.trimEnd().endsWith('/>')).toBe(true);
  });

  it('会话回执末尾给归档入口，排在停止之后', async () => {
    const text = await run(makeManager({ agentStatus: 'running' }));
    expect(text).toContain('<qqbot-cmd-input text="/sessions archive s:9d2c4410" show="归档"/>');
    expect(text.indexOf('show="停止"')).toBeLessThan(text.indexOf('show="归档"'));
  });

  it('有会话时给回放入口，排在回复之后、状态之前', async () => {
    const text = await run(makeManager({ referenceable: true }));
    expect(text).toContain('<qqbot-cmd-input text="/pull s:9d2c4410" show="回放"/>');
    expect(text.indexOf('show="引用"')).toBeLessThan(text.indexOf('show="回放"'));
    expect(text.indexOf('show="回放"')).toBeLessThan(text.indexOf('show="状态"'));
  });

  it('有跨会话引用服务时当前会话也给引用入口，排在状态之前', async () => {
    const text = await run(makeManager({ referenceable: true }));
    expect(text).toContain('<qqbot-cmd-input text="@s:9d2c4410 " show="引用"/>');
    expect(text.indexOf('show="引用"')).toBeLessThan(text.indexOf('show="状态"'));
  });

  it('生成中状态入口在停止入口之前', async () => {
    const text = await run(makeManager({ agentStatus: 'running' }));
    expect(text.indexOf('show="状态"')).toBeLessThan(text.indexOf('show="停止"'));
  });

  it('停止入口恒定给，没有会话时才不给', async () => {
    // 空闲也给：点开由 /stop 自己回答有没有在进行中的活
    expect(await run(makeManager({ agentStatus: 'idle' }))).toContain('/stop');
    expect(await run(makeManager({ active: false }))).not.toContain('/stop');
    // 没有会话时即使替身报有后台任务，也不越权给停止入口
    expect(await run(makeManager({ active: false, liveJobs: 2 }))).not.toContain('/stop');
  });
});

const OTHER_ID = 'session-11112222-3333-4444-5555-666666666666';

/** 再造一个正在生成的后台会话，同时保留当前会话 */
function makeOtherManager(): SessionManager {
  const manager = makeManager({ title: '修登录' });
  const original = manager.getSessionRecord as unknown as ReturnType<typeof vi.fn>;
  const base = original.getMockImplementation()!;
  const otherRecord = {
    sessionId: OTHER_ID,
    agent: {
      status: 'running',
      session: { readEvents: async () => [{ type: 'session/title', data: { title: '后台会话' } }] },
    },
  };
  (manager.listAcquiredSessions as unknown as ReturnType<typeof vi.fn>).mockReturnValue([
    { sessionId: SESSION_ID },
    { sessionId: OTHER_ID },
  ]);
  original.mockImplementation((id?: string) => {
    if (id === OTHER_ID) return otherRecord;
    if (id === undefined) return base();
    return undefined;
  });
  (manager.isCurrentSession as unknown as ReturnType<typeof vi.fn>).mockImplementation(
    (id: string) => id === SESSION_ID,
  );
  return manager;
}

describe('/status <会话 id>', () => {
  it('按短 id 看另一个会话，尾部给回复、回放、状态、切换与停止', async () => {
    const text = await run(makeOtherManager(), config, 's:11112222');
    expect(text).toContain('**会话**: 「后台会话」 · `s:11112222`');
    expect(text).toContain('**状态**: ⚡ 生成中');
    expect(text).toContain('<qqbot-cmd-input text="/to s:11112222 -- " show="回复"/>');
    expect(text).toContain('<qqbot-cmd-input text="/pull s:11112222" show="回放"/>');
    expect(text).toContain('<qqbot-cmd-input text="/status s:11112222" show="状态"/>');
    expect(text).toContain('<qqbot-cmd-input text="/sessions resume s:11112222" show="切换"/>');
    expect(text).toContain('<qqbot-cmd-input text="/stop s:11112222" show="停止"/>');
    expect(text).not.toContain('<qqbot-cmd-input text="/stop" show="停止"/>');
  });

  it('有引用服务时指定当前会话也给引用入口', async () => {
    const text = await run(makeManager({ referenceable: true }), config, 's:9d2c4410');
    expect(text).toContain('<qqbot-cmd-input text="@s:9d2c4410 " show="引用"/>');
  });

  it('目标是当前会话时照常给回复、回放、状态与切换', async () => {
    const text = await run(makeManager({ agentStatus: 'running' }), config, 's:9d2c4410');
    expect(text).toContain('<qqbot-cmd-input text="/to s:9d2c4410 -- " show="回复"/>');
    expect(text).toContain('<qqbot-cmd-input text="/pull s:9d2c4410" show="回放"/>');
    expect(text).toContain('<qqbot-cmd-input text="/status s:9d2c4410" show="状态"/>');
    expect(text).toContain('<qqbot-cmd-input text="/stop s:9d2c4410" show="停止"/>');
    expect(text).toContain('<qqbot-cmd-input text="/sessions resume s:9d2c4410" show="切换"/>');
  });

  it('找不到目标时回警告，不展示当前会话', async () => {
    const text = await run(makeManager(), config, 's:deadbeef');
    expect(text).toContain('⚠️');
    expect(text).toContain('没有匹配的会话');
    expect(text).not.toContain('### 📊 会话状态');
  });

  it('QQ 还没获取的会话先接回来再看状态，不切当前会话', async () => {
    const manager = makeManager({ title: '修登录' });
    const mock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
    mock(manager.listWorkspaceGroups).mockResolvedValue([{
      id: 'ws',
      title: 'repo',
      path: 'D:\\repo',
      missing: false,
      sessions: [{
        id: OTHER_ID,
        title: '后台会话',
        createdAt: 0,
        updatedAt: 0,
        current: false,
        live: true,
        running: true,
      }],
    }]);
    const otherRecord = {
      sessionId: OTHER_ID,
      agent: {
        status: 'running',
        session: { readEvents: async () => [{ type: 'session/title', data: { title: '后台会话' } }] },
      },
    };
    let opened = false;
    mock(manager.getSessionRecord).mockImplementation(
      (id?: string) => (opened && id === OTHER_ID ? otherRecord : undefined),
    );
    // 接回来不等于切过去：当前指针仍指向原来的会话
    mock(manager.isCurrentSession).mockImplementation((id: string) => id === SESSION_ID);
    const switchSession = mock(manager.switchSession);
    switchSession.mockImplementation(async () => {
      opened = true;
      return { ok: true };
    });

    const text = await run(manager, config, 's:11112222');

    expect(switchSession).toHaveBeenCalledTimes(1);
    expect(switchSession.mock.calls[0]?.[1]).toEqual({ openOnly: true });
    expect(text).toContain('**会话**: 「后台会话」 · `s:11112222`');
    expect(text).toContain('**状态**: ⚡ 生成中');
    expect(text).toContain('show="切换"');
  });

  it('已归档的会话不接回，回执给取消归档入口', async () => {
    const manager = makeManager();
    const mock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
    mock(manager.listWorkspaceGroups).mockResolvedValue([{
      id: 'ws',
      title: 'repo',
      path: 'D:\\repo',
      missing: false,
      sessions: [{
        id: OTHER_ID,
        title: '旧会话',
        createdAt: 0,
        updatedAt: 0,
        current: false,
        live: false,
        running: false,
      }],
    }]);
    mock(manager.getSessionRecord).mockReturnValue(undefined);
    mock(manager.switchSession).mockResolvedValue({ ok: false, reason: 'archived' });

    const text = await run(manager, config, 's:11112222');

    expect(text).toContain('已归档');
    expect(text).toContain('取消归档');
    expect(text).not.toContain('### 📊 会话状态');
  });

  it('会话正被别处占用时如实回执', async () => {
    const manager = makeManager();
    const mock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
    mock(manager.listWorkspaceGroups).mockResolvedValue([{
      id: 'ws',
      title: 'repo',
      path: 'D:\\repo',
      missing: false,
      sessions: [{
        id: OTHER_ID,
        createdAt: 0,
        updatedAt: 0,
        current: false,
        live: false,
        running: false,
      }],
    }]);
    mock(manager.getSessionRecord).mockReturnValue(undefined);
    mock(manager.switchSession).mockResolvedValue({ ok: false, reason: 'locked' });

    const text = await run(manager, config, 's:11112222');

    expect(text).toContain('正在别处使用');
    expect(text).not.toContain('### 📊 会话状态');
  });

  it('多给一个目标按参数错误回绝', async () => {
    expect(await run(makeManager(), config, 's:9d2c4410 s:deadbeef'))
      .toBe(`⚠️ 只能看一个会话${usageHint('status')}`);
  });
});

describe('/status（没有会话）', () => {
  it('展示模型（含思考强度）/ preset / 权限的默认值，不标「默认」', async () => {
    const text = await run(makeManager({ active: false }));
    expect(text).toContain('**会话**: 新会话');
    expect(text).toContain('**工作区**: repo · `w:a1b2c3d4` · `D:\\repo` (`main`)');
    expect(text).toContain('**模型**: deepseek/deepseek-v4（高）');
    expect(text).not.toContain('**思考强度**');
    expect(text).toContain('**Preset**: default');
    expect(text).toContain('**权限**: 工作区内修改 (workspace-write)');
    expect(text).not.toContain('默认');
  });

  it('没有会话但留了团队意图时写在同一行', async () => {
    expect(await run(makeManager({ active: false, pendingTeam: true }))).toContain('**会话**: 新会话 · 团队模式');
  });

  it('没有团队意图时不说团队模式', async () => {
    const text = await run(makeManager({ active: false }));
    expect(text).not.toContain('团队模式');
    expect(text).not.toContain('工作树');
  });

  it('没有会话但开了工作树开关时写在同一行', async () => {
    expect(await run(makeManager({ active: false, pendingWorktree: true })))
      .toContain('**会话**: 新会话 · 工作树');
  });

  it('工作树与团队都开着时按顺序缀在同一行', async () => {
    expect(await run(makeManager({ active: false, pendingWorktree: true, pendingTeam: true })))
      .toContain('**会话**: 新会话 · 工作树 · 团队模式');
  });

  it('没有会话时状态行不补后台任务', async () => {
    // 替身照样报有任务：没有会话就没有归属，状态行不能带这个后缀
    expect(await run(makeManager({ active: false, liveJobs: 2 }))).not.toContain('后台任务');
  });

  it('没有会话时不展示上下文', async () => {
    expect(await run(makeManager({ active: false }))).not.toContain('**上下文**:');
  });

  it('没有会话时底部给无参 /status 入口', async () => {
    const text = await run(makeManager({ active: false }));
    expect(text).toContain('<qqbot-cmd-input text="/status" show="状态"/>');
    expect(text).not.toContain('/pull');
    expect(text).not.toContain('/stop');
  });

  it('宿主读不出权限时保留该字段写 —，不整行消失', async () => {
    const manager = makeManager({ active: false });
    (manager.getPermissionPreset as unknown as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    const text = await run(manager);
    expect(text).toContain('**权限**: —');
  });
});
