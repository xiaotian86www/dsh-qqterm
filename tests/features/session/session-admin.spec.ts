/**
 * SessionManager 的会话管理能力：列表 / 恢复 / 归档 / 取消归档
 *
 * 宿主侧只提供「列举、stat、归档集」三类事实；切换与归档的编排（释放 agent、
 * 映射回滚、悬空映射重指向、归档前先停工作）都在 manager 里，这里逐条钉住。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { withPlatform } from '../../fixtures/platform.ts';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { Logger } from '../../../src/types.ts';
import type { DshAgent, DshAgentHandle, DshAgentRegistry } from '../../../src/features/session/types.ts';
import type { SessionInteractions } from '../../../src/features/session/session-manager.ts';

const env = vi.hoisted(() => ({ home: '' }));

const { SessionManager } = await import('../../../src/features/session/session-manager.ts');
const { createHostAdapter } = await import('../../../src/host/adapter.ts');
const { SessionPrefsStore } = await import('../../../src/persistence/session-prefs-store.ts');
const prefsStore = () => new SessionPrefsStore({ path: `${env.home}/model-prefs.json` });

const APP_ID = 'app1';
/** 聊天会话只有一个 */
const KEY = `qqterm:${APP_ID}:chat`;

const WORKSPACE = () => join(env.home, 'workspace');

/** 最近一次 createCtx 造的归档集（断言用；每个用例都会被重建） */
let archivedIds = new Set<string>();

/** 最近一次 createCtx 造的 registry 替身（断言宿主调用 / 注入失败用） */
let registryStub: Record<string, unknown> | undefined;

interface StoredSession {
  id: string;
  cwd?: string;
  parentSession?: string;
  origin?: 'subagent';
  createdAt?: number;
  /** 宿主摘要的 blank：还没有过人类轮次 */
  blank?: boolean;
  /** 是否 live（没有 cwd 的 live 会话在 Web 侧栏也可见） */
  live?: boolean;
}

function fakeAgent(id: string, cwd?: string): DshAgent {
  return {
    id,
    ctx: {} as Context,
    status: 'idle',
    session: {
      id,
      readEvents: async () => [],
      ...(cwd === undefined ? {} : { header: { id, cwd } }),
    },
    cancel: vi.fn(),
    followup: vi.fn(),
    whenIdle: vi.fn(async () => {}),
  } as unknown as DshAgent;
}

function fakeHandle(id: string, cwd?: string): DshAgentHandle {
  return { agent: fakeAgent(id, cwd), dispose: vi.fn(async () => {}) };
}

/** inject 保证存在的宿主服务 */
function hostServices() {
  return {
    llm: { listProviders: () => [{ id: 'p', name: 'p' }], listModels: async () => [], resolveModelInfo: async () => ({}) },
    sessionProjections: { getProjections: () => ({ values: {} }) },
    sessionController: {
      selectModel: async (request: { provider: string; model: string; reasoningEffort?: string }) => ({
        selected: {
          provider: request.provider,
          model: request.model,
          ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
        },
      }),
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
  };
}

function createRegistry() {
  const handles: DshAgentHandle[] = [];
  const live = new Map<string, DshAgent>();
  const registry = {
    get: vi.fn((id: string) => live.get(id)),
    list: vi.fn(() => [...new Set(live.values())]),
    resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => {
      const handle = fakeHandle(resumeSessionId);
      handles.push(handle);
      live.set(handle.agent.id, handle.agent);
      live.set(resumeSessionId, handle.agent);
      return handle;
    }),
    create: vi.fn(async ({ sessionId, meta }: { sessionId: string; meta?: { cwd?: string } }) => {
      // 宿主把建会话时传的 cwd 写进 header.cwd：工作区归属按它算
      const handle = fakeHandle(sessionId, meta?.cwd);
      handles.push(handle);
      live.set(handle.agent.id, handle.agent);
      live.set(sessionId, handle.agent);
      return handle;
    }),
  };
  return { registry, handles };
}

function createLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
}

function createCtx(options: {
  sessions?: StoredSession[];
  withQuery?: boolean;
  /** 初始归档集 */
  archived?: string[];
  /** 让宿主的归档调用抛指定错误（按 name 识别） */
  archiveThrows?: 'WorkspaceUnknownSessionError' | 'WorkspaceActiveSessionError';
  /** 模拟宿主 workingDirectory 服务（默认工作目录 / 会话生效目录） */
  workingDirectory?: { defaultDirectory?: string; get?: (session: unknown) => string };
  /** registry 里的工作区（`/new` 的工作区目标按短 id 匹配、`/sessions all` 分组用） */
  workspaces?: Array<{ id: string; path: string; title: string; sessionIds?: string[] }>;
  resume?: (sessionId: string) => Promise<DshAgentHandle>;
  /** 模拟宿主 sessionTitle 服务（/sessions rename 用） */
  sessionTitle?: { rename: (session: unknown, title: string) => { title: string } };
  /** 模拟宿主 sessionController.list 的 updatedAt（会话 id → 最近人类消息时间） */
  recency?: Record<string, number>;
  /** 模拟宿主 worktree 投影：会话 id → created[]（/sessions 列表的工作树标记用） */
  worktrees?: Record<string, readonly unknown[]>;
  /** 模拟宿主 sessionQuery.readSession 可读到的日志（/pull 取事件用） */
  sessionEvents?: Record<string, readonly unknown[]>;
}): Context {
  const sessions = options.sessions ?? [];
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const persistence = {
    stat: async (id: string) => (byId.has(id) ? { header: { id, cwd: byId.get(id)?.cwd ?? WORKSPACE() } } : undefined),
    list: async () => sessions.map((session) => ({ header: session })),
  };
  const query = options.withQuery
    ? {
      listSessions: async () => sessions.map((session) => ({ header: session, live: session.live === true })),
      readTitleSnapshots: async (ids: readonly string[]) => ids.map((id) => ({
        sessionId: id,
        status: 'fulfilled' as const,
        value: { session: { id }, title: { title: `标题-${id.slice(-4)}` } },
      })),
      readSession: async (id: string) => ({ events: options.sessionEvents?.[id] ?? [] }),
      observeSession: async (id: string) => {
        const worktree = options.worktrees?.[id];
        return { projections: { values: worktree === undefined ? {} : { worktree } } };
      },
    }
    : undefined;

  archivedIds = new Set(options.archived ?? []);
  const throwArchive = (): never => {
    const error = new Error(`mock ${options.archiveThrows}`);
    error.name = options.archiveThrows ?? 'Error';
    throw error;
  };
  const registry = {
    create: vi.fn(async (path: string) => ({
      id: `w-${basename(path)}`,
      defaultEnvironmentId: `env-${basename(path)}`,
      path,
      title: basename(path),
      attachSession: async () => {},
    })),
    list: vi.fn(() => (options.workspaces ?? []).map((workspace) => ({
      ...workspace,
      defaultEnvironmentId: `env-${workspace.id}`,
      sessionIds: workspace.sessionIds ?? [],
    }))),
    environments: {
      mainDirectory: vi.fn((id: string) => {
        const found = (options.workspaces ?? []).find((workspace) => `env-${workspace.id}` === id);
        return found?.path ?? '';
      }),
    },
    resolveBySession: vi.fn((sessionId: string) => {
      const found = (options.workspaces ?? []).find((workspace) => (workspace.sessionIds ?? []).includes(sessionId));
      return found === undefined ? undefined : { ...found, attachSession: async () => {} };
    }),
    get archivedSessionIds(): readonly string[] {
      return [...archivedIds];
    },
    archiveSession: vi.fn(async (id: string): Promise<void> => {
      if (options.archiveThrows !== undefined) throwArchive();
      archivedIds.add(id);
    }),
    unarchiveSession: vi.fn(async (id: string): Promise<void> => {
      archivedIds.delete(id);
    }),
  };
  registryStub = registry;
  const sessionController = {
    list: async () => ({
      items: sessions.map((session) => ({
        sessionId: session.id,
        updatedAt: options.recency?.[session.id] ?? session.createdAt ?? 0,
        blank: session.blank === true,
      })),
    }),
  };
  const worktreeState = (session: unknown): readonly unknown[] | undefined => {
    const id = (session as { id?: string } | undefined)?.id;
    return id === undefined ? undefined : options.worktrees?.[id];
  };
  const projections = {
    getProjections: (session: unknown, keys?: readonly string[]) => {
      if (keys !== undefined && !keys.includes('worktree')) return { values: {} };
      const state = worktreeState(session);
      return { values: state === undefined ? {} : { worktree: state } };
    },
  };

  return {
    ...hostServices(),
    sessionProjections: projections,
    sessionPersistence: persistence,
    sessionQuery: query ?? {
      listSessions: async () => sessions.map((session) => ({ header: session, live: session.live === true })),
      readTitleSnapshots: async () => [],
    },
    workingDirectory: options.workingDirectory,
    workspaceRegistry: registryStub,
    sessionTitle: options.sessionTitle ?? { rename: () => ({ title: '' }) },
    sessionController,
    agentPresets: { serviceFor: () => undefined },
    permissionPresets: { names: [], optionOf: () => undefined },
    get: (name: string) => {
      if (name === 'sessionPersistence') return persistence;
      if (name === 'sessionQuery') return query;
      if (name === 'workspaceRegistry') return registryStub;
      if (name === 'workingDirectory') return options.workingDirectory;
      if (name === 'sessionTitle') return options.sessionTitle;
      if (name === 'sessionController') return sessionController;
      if (name === 'sessionProjections') return projections;
      return (hostServices() as Record<string, unknown>)[name];
    },
    on: vi.fn(),
  } as unknown as Context;
}

function createManager(ctx: Context, registry = createRegistry().registry, logger = createLogger(), interactions?: SessionInteractions) {
  const config = ConfigSchema({
    appId: APP_ID,
    appSecret: 'secret',
    provider: 'p',
    model: 'm',
  } as QQTermConfig);
  const hostCtx = Object.create(ctx) as Context & { get(name: string): unknown };
  hostCtx.get = (name: string) => name === 'agents' ? registry : (ctx as unknown as { get(name: string): unknown }).get(name);
  const host = createHostAdapter(hostCtx, logger);
  const manager = new SessionManager(host, registry as DshAgentRegistry, config, logger, prefsStore(), `${env.home}/workspace`, interactions);
  managers.push(manager);
  return { manager, registry, logger };
}

function makeInteractions(over: Partial<SessionInteractions> = {}): SessionInteractions {
  return {
    hasPendingQuestion: vi.fn(() => false),
    answerQuestion: vi.fn(() => false),
    replayApproval: vi.fn(() => false),
    replayQuestion: vi.fn(() => false),
    offerRetry: vi.fn(() => false),
    offerConfirmation: vi.fn(),
    cancelPending: vi.fn(),
    handoffPending: vi.fn(),
    cancelConfirmation: vi.fn(),
    ...over,
  };
}

const managers: Array<InstanceType<typeof SessionManager>> = [];

/** 造一个磁盘上的会话目录 */
function persistedId(key = KEY): string | undefined {
  return prefsStore().getSessionId(key);
}

beforeEach(() => {
  env.home = mkdtempSync(join(tmpdir(), 'qqterm-admin-'));
  mkdirSync(WORKSPACE(), { recursive: true });
  archivedIds = new Set();
  registryStub = undefined;
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.disposeAll()));
  rmSync(env.home, { recursive: true, force: true });
});

describe('listWorkspaceGroups', () => {
  it('已获取会话在分组视图里带 running / workspace 标记', async () => {
    const id = 'session-active';
    const ctx = createCtx({
      withQuery: true,
      sessions: [{ id, cwd: WORKSPACE(), createdAt: 1 }],
      workspaces: [{ id: 'w1', path: WORKSPACE(), title: 'repo', sessionIds: [id] }],
    });
    const { manager } = createManager(ctx);
    await manager.switchSession(id);
    manager.findBySessionId(id)!.agent.status = 'running';

    const groups = await manager.listWorkspaceGroups();
    const entry = groups.flatMap((group) => group.sessions).find((session) => session.id === id);

    expect(entry).toMatchObject({ running: true, workspace: 'repo' });
    expect(entry).not.toHaveProperty('held');
  });

  it('父会话带仍在生成的子会话数（含隔代，非 subagent 派生不算）', async () => {
    const parent = 'session-parent';
    const child = 'session-child';
    const grandchild = 'session-grandchild';
    const fork = 'session-fork';
    const ctx = createCtx({
      withQuery: true,
      sessions: [
        { id: parent, cwd: WORKSPACE(), createdAt: 4 },
        { id: child, cwd: WORKSPACE(), parentSession: parent, origin: 'subagent', createdAt: 3 },
        { id: grandchild, cwd: WORKSPACE(), parentSession: child, origin: 'subagent', createdAt: 2 },
        { id: fork, cwd: WORKSPACE(), parentSession: parent, createdAt: 1 },
      ],
      workspaces: [{ id: 'w1', path: WORKSPACE(), title: 'repo', sessionIds: [parent] }],
    });
    const { registry } = createRegistry();
    await registry.resume({ resumeSessionId: child });
    await registry.resume({ resumeSessionId: grandchild });
    await registry.resume({ resumeSessionId: fork });
    (registry.get(child)!.session as { header?: unknown }).header = {
      id: child, parentSession: parent, origin: 'subagent',
    };
    (registry.get(grandchild)!.session as { header?: unknown }).header = {
      id: grandchild, parentSession: child, origin: 'subagent',
    };
    (registry.get(fork)!.session as { header?: unknown }).header = {
      id: fork, parentSession: parent,
    };
    registry.get(child)!.status = 'idle';
    registry.get(grandchild)!.status = 'running';
    registry.get(fork)!.status = 'running';
    const { manager } = createManager(ctx, registry);

    const groups = await manager.listWorkspaceGroups();
    const entryOfParent = (): unknown => groups
      .flatMap((group) => group.sessions)
      .find((session) => session.id === parent);

    expect(entryOfParent()).toMatchObject({ running: false, runningChildren: 1 });

    await manager.switchSession(parent);
    expect(await manager.runningChildCount(parent)).toBe(1);

    registry.get(child)!.status = 'running';
    const again = await manager.listWorkspaceGroups();
    const updated = again
      .flatMap((group) => group.sessions)
      .find((session) => session.id === parent);
    expect(updated).toMatchObject({ runningChildren: 2 });
    expect(await manager.runningChildCount()).toBe(2);
  });

  it('组内按最近人类消息时间倒序，同时间按 id 升序（Web 侧栏的次序）', async () => {
    const ctx = createCtx({
      withQuery: true,
      sessions: [
        { id: 'session-c', cwd: WORKSPACE(), createdAt: 300 },
        { id: 'session-b', cwd: WORKSPACE(), createdAt: 200 },
        { id: 'session-a', cwd: WORKSPACE(), createdAt: 100 },
      ],
      workspaces: [{ id: 'w1', path: WORKSPACE(), title: 'repo', sessionIds: ['session-a', 'session-b', 'session-c'] }],
      recency: { 'session-a': 900, 'session-b': 900, 'session-c': 700 },
    });
    const { manager } = createManager(ctx);

    const groups = await manager.listWorkspaceGroups();

    expect(groups.flatMap((group) => group.sessions.map((session) => session.id)))
      .toEqual(['session-a', 'session-b', 'session-c']);
  });

  it('cwd 落在工作区但未记账的会话进「未分组」（与 Web 一致，不再按 cwd 兜底）', async () => {
    const ctx = createCtx({
      withQuery: true,
      sessions: [{ id: 'session-loose', cwd: WORKSPACE(), createdAt: 1 }],
      workspaces: [{ id: 'w1', path: WORKSPACE(), title: 'repo', sessionIds: [] }],
    });
    const { manager } = createManager(ctx);

    const groups = await manager.listWorkspaceGroups();

    expect(groups.find((group) => group.id === 'w1')?.sessions).toEqual([]);
    expect(groups.find((group) => group.id === 'ungrouped')?.sessions.map((session) => session.id))
      .toEqual(['session-loose']);
  });

  it('分组只认 workspace.sessionIds：成员 cwd 不一致也留在原工作区', async () => {
    const ctx = createCtx({
      withQuery: true,
      sessions: [{ id: 'session-moved', cwd: join(env.home, 'elsewhere'), createdAt: 1 }],
      workspaces: [{ id: 'w1', path: WORKSPACE(), title: 'repo', sessionIds: ['session-moved'] }],
    });
    const { manager } = createManager(ctx);

    const groups = await manager.listWorkspaceGroups();

    expect(groups.find((group) => group.id === 'w1')?.sessions.map((session) => session.id))
      .toEqual(['session-moved']);
    expect(groups.some((group) => group.id === 'ungrouped')).toBe(false);
  });

  it('blank 会话只显示当前那个（Web 侧栏同一口径）', async () => {
    const ctx = createCtx({
      withQuery: true,
      sessions: [
        { id: 'session-blank', cwd: WORKSPACE(), createdAt: 2, blank: true },
        { id: 'session-live', cwd: WORKSPACE(), createdAt: 1 },
      ],
      workspaces: [{ id: 'w1', path: WORKSPACE(), title: 'repo', sessionIds: ['session-blank', 'session-live'] }],
    });
    const { manager } = createManager(ctx);

    const before = await manager.listWorkspaceGroups();
    expect(before.find((group) => group.id === 'w1')?.sessions.map((session) => session.id))
      .toEqual(['session-live']);

    await manager.switchSession('session-blank');
    const after = await manager.listWorkspaceGroups();
    expect(after.find((group) => group.id === 'w1')?.sessions.map((session) => session.id))
      .toEqual(['session-blank', 'session-live']);
  });

  it('没有 cwd 的会话只留 live 的（Web 的列表口径）', async () => {
    const ctx = createCtx({
      withQuery: true,
      sessions: [
        { id: 'session-live', live: true, createdAt: 2 },
        { id: 'session-cold', createdAt: 1 },
      ],
      workspaces: [{ id: 'w1', path: WORKSPACE(), title: 'repo', sessionIds: ['session-live', 'session-cold'] }],
    });
    const { manager } = createManager(ctx);

    const groups = await manager.listWorkspaceGroups();

    expect(groups.find((group) => group.id === 'w1')?.sessions.map((session) => session.id))
      .toEqual(['session-live']);
  });

});

describe('listWorkspaceGroups — 工作树随列表快照补齐', () => {
  it('列表本身不读标题与工作树，只为传入的条目补明细', async () => {
    const first = 'session-aaa1';
    const second = 'session-bbb2';
    const ctx = createCtx({
      withQuery: true,
      sessions: [
        { id: first, cwd: WORKSPACE(), createdAt: 2 },
        { id: second, cwd: WORKSPACE(), createdAt: 1 },
      ],
      workspaces: [{ id: 'w1', path: WORKSPACE(), title: 'repo', sessionIds: [first, second] }],
      worktrees: {
        [first]: [],
        [second]: [{ worktree: { path: join(env.home, 'tree-b'), branch: 'qq/b' } }],
      },
    });
    const { manager } = createManager(ctx);

    const entries = (await manager.listWorkspaceGroups()).flatMap((group) => group.sessions);
    expect(entries.map((entry) => [entry.title, entry.worktree]))
      .toEqual([[undefined, undefined], [undefined, undefined]]);

    await manager.fillSessionDetails([entries[0]!]);
    expect(entries[0]).toMatchObject({ title: '标题-aaa1', worktree: false });
    expect(entries[1]?.title).toBeUndefined();
    expect(entries[1]?.worktree).toBeUndefined();
  });

  it('已获取会话读进程内投影，冷会话问宿主（不 attach）', async () => {
    const liveId = 'session-live-tree';
    const coldId = 'session-cold-tree';
    const ctx = createCtx({
      withQuery: true,
      sessions: [
        { id: liveId, cwd: WORKSPACE(), createdAt: 2 },
        { id: coldId, cwd: WORKSPACE(), createdAt: 1 },
      ],
      workspaces: [{ id: 'w1', path: WORKSPACE(), title: 'repo', sessionIds: [liveId, coldId] }],
      worktrees: {
        [liveId]: [{ worktree: { path: join(env.home, 'tree-a'), branch: 'qq/a' } }],
        [coldId]: [{ worktree: { path: join(env.home, 'tree-b'), branch: 'qq/b' } }],
      },
    });
    const { manager } = createManager(ctx);
    await manager.switchSession(liveId);

    const entries = (await manager.listWorkspaceGroups())
      .flatMap((group) => group.sessions);
    await manager.fillSessionDetails(entries);

    expect(entries.find((entry) => entry.id === liveId)?.worktree).toBe(true);
    expect(entries.find((entry) => entry.id === coldId)?.worktree).toBe(true);
    // 冷会话只读，不因列表而接回来
    expect(manager.findBySessionId(coldId)).toBeUndefined();
  });

  it('没有建树记录标 false，读不到就保持 undefined', async () => {
    const plainId = 'session-plain';
    const readable = createCtx({
      withQuery: true,
      sessions: [{ id: plainId, cwd: WORKSPACE(), createdAt: 1 }],
      workspaces: [{ id: 'w1', path: WORKSPACE(), title: 'repo', sessionIds: [plainId] }],
      worktrees: { [plainId]: [] },
    });
    const readableManager = createManager(readable).manager;
    const plainEntries = (await readableManager.listWorkspaceGroups())
      .flatMap((group) => group.sessions);
    await readableManager.fillSessionDetails(plainEntries);
    expect(plainEntries[0]?.worktree).toBe(false);

    // 宿主没给 observeSession：查不到就保持 undefined，渲染层按没有处理
    const unreadable = createCtx({
      withQuery: false,
      sessions: [{ id: plainId, cwd: WORKSPACE(), createdAt: 1 }],
      workspaces: [{ id: 'w1', path: WORKSPACE(), title: 'repo', sessionIds: [plainId] }],
    });
    const unreadableManager = createManager(unreadable).manager;
    const unknownEntries = (await unreadableManager.listWorkspaceGroups())
      .flatMap((group) => group.sessions);
    await unreadableManager.fillSessionDetails(unknownEntries);
    expect(unknownEntries[0]?.worktree).toBeUndefined();
  });
});

describe('resolveDirectory', () => {
  it('只接受绝对路径，短 id 与目录名都回 not-absolute', () => {
    const other = join(env.home, 'other-ws');
    mkdirSync(other, { recursive: true });
    const ctx = createCtx({
      workspaces: [{ id: 'b1b2c3d4-1111-4111-8111-111111111111', path: other, title: 'other-ws' }],
    });
    const { manager } = createManager(ctx);

    expect(manager.resolveDirectory('w:b1b2c3d4'))
      .toEqual({ ok: false, reason: 'not-absolute', arg: 'w:b1b2c3d4' });
    expect(manager.resolveDirectory('other-ws'))
      .toEqual({ ok: false, reason: 'not-absolute', arg: 'other-ws' });
  });

  it('绝对路径命中已知工作区取标题，新目录和缺失目录分别判定', () => {
    const other = join(env.home, 'other-ws');
    const fresh = join(env.home, 'brand-new');
    mkdirSync(other, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    const ctx = createCtx({
      workspaces: [{ id: 'b1b2c3d4-1111-4111-8111-111111111111', path: other, title: '用户改过的标题' }],
    });
    const { manager } = createManager(ctx);

    expect(manager.resolveDirectory(other)).toEqual({
      ok: true, title: '用户改过的标题', shortId: 'w:b1b2c3d4', path: other, isNew: false,
    });
    expect(manager.resolveDirectory(fresh)).toMatchObject({
      ok: true, title: 'brand-new', path: fresh, isNew: true,
    });
    expect(manager.resolveDirectory(join(env.home, 'nope')))
      .toMatchObject({ ok: false, reason: 'missing' });
  });

});

describe('resolveWorkspace', () => {
  it('只按短 id 匹配，绝对路径、标题与目录名都不参与匹配', () => {
    const other = join(env.home, 'other-ws');
    const fresh = join(env.home, 'brand-new');
    mkdirSync(other, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    const ctx = createCtx({
      workspaces: [{ id: 'b1b2c3d4-1111-4111-8111-111111111111', path: other, title: '用户改过的标题' }],
    });
    const { manager } = createManager(ctx);

    expect(manager.resolveWorkspace('w:b1b2c3d4')).toEqual({
      ok: true, title: '用户改过的标题', shortId: 'w:b1b2c3d4', path: other, isNew: false,
    });
    expect(manager.resolveWorkspace('other-ws')).toEqual({ ok: false, reason: 'not-found', arg: 'other-ws' });
    expect(manager.resolveWorkspace('w:b1')).toEqual({ ok: false, reason: 'too-short', arg: 'w:b1' });
    expect(manager.resolveWorkspace('w:ffffffff')).toEqual({ ok: false, reason: 'not-found', arg: 'w:ffffffff' });
    expect(manager.listWorkspaceInfos().map((info) => info.shortId)).toEqual(['w:b1b2c3d4']);
    expect(manager.resolveWorkspace(other)).toEqual({ ok: false, reason: 'not-found', arg: other });
    expect(manager.resolveWorkspace(fresh)).toEqual({ ok: false, reason: 'not-found', arg: fresh });
    expect(manager.resolveWorkspace(join(env.home, 'nope'))).toEqual({ ok: false, reason: 'not-found', arg: join(env.home, 'nope') });
  });

  it('短 id 前缀命中多个工作区时回 ambiguous', () => {
    const first = join(env.home, 'first');
    const second = join(env.home, 'second');
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    const ctx = createCtx({
      workspaces: [
        { id: 'b1b2c3d4-1111-4111-8111-111111111111', path: first, title: 'first' },
        { id: 'b1b2ffff-1111-4111-8111-111111111111', path: second, title: 'second' },
      ],
    });
    const { manager } = createManager(ctx);

    expect(manager.resolveWorkspace('w:b1b2')).toEqual({
      ok: false, reason: 'ambiguous', matches: expect.arrayContaining([first, second]),
    });
  });

});

describe('switchSession', () => {
  it('恢复成功：只切 current，旧 agent 保留并继续接收', async () => {
    const target = 'session-target';
    const ctx = createCtx({ sessions: [{ id: target, cwd: WORKSPACE() }] });
    const { manager } = createManager(ctx);

    const before = await manager.getOrCreate();
    expect(before.sessionId).not.toBe(target);

    const outcome = await manager.switchSession(target);

    expect(outcome).toEqual({ ok: true });
    // 切走不 dispose、不 cancel，切走的会话仍在已获取集合里继续回 QQ
    expect(before.handle?.dispose).not.toHaveBeenCalled();
    expect(manager.findBySessionId(before.sessionId)).toBe(before);
    expect(manager.getSessionRecord()?.sessionId).toBe(target);
    expect(persistedId()).toBe(target);
  });

  it('恢复归档会话：先取消归档，成功结果带 unarchived 标记', async () => {
    const target = 'session-archived';
    const ctx = createCtx({ sessions: [{ id: target, cwd: WORKSPACE() }], archived: [target] });
    const { manager } = createManager(ctx);

    const outcome = await manager.switchSession(target);

    expect(outcome.ok).toBe(true);
    expect(outcome.unarchived).toBe(true);
    expect(archivedIds.has(target)).toBe(false);
    expect(persistedId()).toBe(target);
  });

  it('取消归档失败时拒绝恢复，映射保持原样', async () => {
    const target = 'session-archived';
    prefsStore().setSessionId(KEY, 'session-original');
    const ctx = createCtx({ sessions: [{ id: target, cwd: WORKSPACE() }], archived: [target] });
    (registryStub?.['unarchiveSession'] as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('EIO'));
    const { manager } = createManager(ctx);

    const outcome = await manager.switchSession(target);

    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain('取消归档失败');
    expect(persistedId()).toBe('session-original');
  });

  it('目标会话不存在：不改映射，也不触发 resume', async () => {
    const ctx = createCtx({ sessions: [] });
    const { manager, registry } = createManager(ctx);
    await manager.getOrCreate();
    const original = persistedId();

    const outcome = await manager.switchSession('session-missing');

    expect(outcome.reason).toBe('not-found');
    expect(persistedId()).toBe(original);
    expect(registry.resume).toHaveBeenCalledTimes(1); // 只有首次 getOrCreate 那次
  });

  it('恢复失败：映射保持原样，也不留下半成品记录', async () => {
    const target = 'session-target';
    prefsStore().setSessionId(KEY, 'session-original');
    // 目标会话在盘上（存在性求证为 true），但 resume 被别的进程占用
    const ctx = createCtx({ sessions: [{ id: 'session-original', cwd: WORKSPACE() }, { id: target, cwd: WORKSPACE() }] });
    const { manager, registry } = createManager(ctx);
    registry.resume.mockImplementation(async ({ resumeSessionId }: { resumeSessionId: string }) => {
      if (resumeSessionId === target) throw new Error('ownership taken by web');
      return fakeHandle(resumeSessionId);
    });

    const outcome = await manager.switchSession(target);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('locked');
    expect(persistedId()).toBe('session-original');
    expect(manager.getSessionRecord()).toBeUndefined();
  });

  it('归档不是当前的会话：不动当前映射', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const ctx = createCtx({ sessions: [{ id: 'session-other', cwd: WORKSPACE() }] });
    const { manager } = createManager(ctx);

    const outcome = await manager.archiveSession('session-other');

    expect(outcome.ok).toBe(true);
    expect(prefsStore().getSessionId(KEY)).toBe('session-current');
  });
});

describe('archiveSession', () => {
  it('归档当前会话：释放记录、写归档集、清空映射', async () => {
    const id = 'session-doomed';
    prefsStore().setSessionId(KEY, id);
    const ctx = createCtx({ sessions: [{ id, cwd: WORKSPACE() }] });
    const { registry, handles } = createRegistry();
    const { manager } = createManager(ctx, registry);
    await manager.getOrCreate();

    const outcome = await manager.archiveSession(id);

    expect(outcome.ok).toBe(true);
    expect(archivedIds.has(id)).toBe(true);
    // 进程内 agent 必须先停掉，否则宿主会把会话判成「仍在运行」
    expect(handles[0]?.dispose).toHaveBeenCalled();
    expect(manager.getSessionRecord()).toBeUndefined();
    // 映射不能还指着归档会话，否则下一条消息会被宿主的 pre-step 闸门拒掉
    expect(persistedId()).toBeUndefined();
    expect(manager.currentSessionId()).toBeUndefined();
  });

  it('归档别的会话：映射不指向它就保持不变', async () => {
    const id = 'session-shared';
    prefsStore().setSessionId(KEY, 'session-current');
    const ctx = createCtx({ sessions: [{ id, cwd: WORKSPACE() }] });
    const { manager } = createManager(ctx);

    const outcome = await manager.archiveSession(id);

    expect(outcome.ok).toBe(true);
    expect(prefsStore().getSessionId(KEY)).toBe('session-current');
  });

  it('重复归档是幂等的：仍返回成功并标记 alreadyArchived', async () => {
    const id = 'session-already';
    const ctx = createCtx({ sessions: [{ id, cwd: WORKSPACE() }], archived: [id] });
    const { manager } = createManager(ctx);

    const outcome = await manager.archiveSession(id);

    expect(outcome.ok).toBe(true);
    expect(outcome.alreadyArchived).toBe(true);
  });

  it('宿主报会话不存在时归一成 not-found', async () => {
    const id = 'session-gone';
    const ctx = createCtx({
      sessions: [{ id, cwd: WORKSPACE() }],
      archiveThrows: 'WorkspaceUnknownSessionError',
    });
    const { manager } = createManager(ctx);

    const outcome = await manager.archiveSession(id);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('not-found');
  });

  it('宿主报会话仍活跃时归一成 busy，且不动映射', async () => {
    const id = 'session-busy';
    prefsStore().setSessionId(KEY, id);
    const ctx = createCtx({
      sessions: [{ id, cwd: WORKSPACE() }],
      archiveThrows: 'WorkspaceActiveSessionError',
    });
    const { manager } = createManager(ctx);

    const outcome = await manager.archiveSession(id);

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('busy');
    expect(persistedId()).toBe(id);
  });

  it('归档冷会话只改宿主的归档状态，清单里仍带 archived 标记', async () => {
    const id = 'session-cold';
    const ctx = createCtx({ sessions: [{ id, cwd: WORKSPACE() }] });
    const { manager } = createManager(ctx);

    const outcome = await manager.archiveSession(id);

    expect(outcome.ok).toBe(true);
    expect(archivedIds.has(id)).toBe(true);
    const groups = await manager.listWorkspaceGroups();
    const entry = groups.flatMap((group) => group.sessions).find((session) => session.id === id);
    expect(entry).toMatchObject({ id, archived: true });
  });

});

describe('工作区跟随会话', () => {
  it('新会话落在宿主的默认工作区目录（不再用插件固定目录）', async () => {
    const defaultWs = join(env.home, 'default-ws');
    mkdirSync(defaultWs, { recursive: true });
    const ctx = createCtx({ sessions: [], workingDirectory: { defaultDirectory: defaultWs } });
    const { manager } = createManager(ctx);

    await manager.getOrCreate();

    expect(registryStub?.['create']).toHaveBeenCalledWith(defaultWs);
    expect((await manager.currentWorkspaceInfo())?.path).toBe(defaultWs);
  });

  it('切换到别的工作区的会话后，工作目录跟着切', async () => {
    const other = join(env.home, 'other-ws');
    mkdirSync(other, { recursive: true });
    const ctx = createCtx({
      withQuery: true,
      sessions: [
        { id: 'session-a', cwd: WORKSPACE(), createdAt: 1 },
        { id: 'session-b', cwd: other, createdAt: 2 },
      ],
    });
    const { registry } = createRegistry();
    registry.resume.mockImplementation(async ({ resumeSessionId }: { resumeSessionId: string }) => (
      fakeHandle(resumeSessionId, resumeSessionId === 'session-b' ? other : WORKSPACE())
    ));
    const { manager } = createManager(ctx, registry);

    await manager.getOrCreate();

    const outcome = await manager.switchSession('session-b');

    expect(outcome.ok).toBe(true);
    // 工作目录跟着目标会话走
    expect((await manager.currentWorkspaceInfo())?.path).toBe(other);
    // 全部会话视图不做工作区过滤，两个工作区都列
    const groups = await manager.listWorkspaceGroups();
    expect(groups.flatMap((group) => group.sessions.map((session) => session.id))).toContain('session-b');
  });

  it('/new 之后仍然留在同一个工作区', async () => {
    const defaultWs = join(env.home, 'default-ws');
    mkdirSync(defaultWs, { recursive: true });
    const ctx = createCtx({ sessions: [], workingDirectory: { defaultDirectory: defaultWs } });
    const { manager } = createManager(ctx);

    await manager.getOrCreate();
    await manager.remove();
    await manager.getOrCreate();

    expect((await manager.currentWorkspaceInfo())?.path).toBe(defaultWs);
    // 两次创建都落在同一个目录
    const calls = (registryStub?.['create'] as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.every((args) => args[0] === defaultWs)).toBe(true);
  });

  it('运行期 cd 只改会话的运行目录：/get 跟着走，工作区与落点不动', async () => {
    const moved = join(env.home, 'cd-target');
    mkdirSync(moved, { recursive: true });
    let live = WORKSPACE();
    const ctx = createCtx({
      withQuery: true,
      sessions: [{ id: 'session-a', cwd: WORKSPACE() }],
      workingDirectory: { defaultDirectory: WORKSPACE(), get: () => live },
    });
    const { manager } = createManager(ctx);
    await manager.getOrCreate();
    const landed = prefsStore().getDirectory(KEY);

    // 宿主把会话的 working-directory/change 写进日志，这里直接翻它的实时值
    live = moved;

    // /get、/ls 的基准跟运行目录走
    expect((await manager.currentWorkspaceInfo())?.path).toBe(moved);
    // /status 的工作区与落点仍是会话的工作区，cd 不写 prefs
    expect((await manager.chatWorkspaceInfo())?.path).toBe(WORKSPACE());
    expect(prefsStore().getDirectory(KEY)).toBe(landed);
  });
});

describe('changeChatDirectory（换工作目录）', () => {
  const OTHER = () => join(env.home, 'other-ws');
  const OTHER_ID = 'b1b2c3d4-1111-4111-8111-111111111111';

  it('还没有会话时按绝对路径切换，记录落到 prefs', async () => {
    mkdirSync(OTHER(), { recursive: true });
    const ctx = createCtx({ workspaces: [{ id: OTHER_ID, path: OTHER(), title: 'other-ws' }] });
    const { manager } = createManager(ctx);

    const outcome = await manager.changeChatDirectory(OTHER());

    expect(outcome).toMatchObject({ ok: true, title: 'other-ws', path: OTHER(), isNew: false });
    expect((await manager.currentWorkspaceInfo())?.path).toBe(OTHER());
    // 落盘：重启后靠它优先读回
    expect(prefsStore().getDirectory(KEY)).toBe(OTHER());
  });

  it('重启后优先加载上次记下的工作目录', async () => {
    mkdirSync(OTHER(), { recursive: true });
    const ctx = createCtx({ workspaces: [{ id: OTHER_ID, path: OTHER(), title: 'other-ws' }] });
    const { manager } = createManager(ctx);
    await manager.changeChatDirectory(OTHER());

    // 模拟宿主重启：新实例先从 prefs 读回目录，目录不在了才退回默认值
    const { manager: restarted } = createManager(ctx);
    expect((await restarted.currentWorkspaceInfo())?.path).toBe(OTHER());
  });

  it('上次记下的目录已不存在时退回宿主默认工作区', async () => {
    prefsStore().setDirectory(KEY, join(env.home, 'gone'));
    const ctx = createCtx({ sessions: [] });
    const { manager } = createManager(ctx);

    expect((await manager.currentWorkspaceInfo())?.path).toBe(`${env.home}/workspace`);
  });

  it('短 id、标题与目录名都不能选中，绝对路径仍取登记标题', async () => {
    mkdirSync(OTHER(), { recursive: true });
    const renamed = join(env.home, 'renamed');
    mkdirSync(renamed, { recursive: true });
    const ctx = createCtx({
      workspaces: [
        { id: OTHER_ID, path: OTHER(), title: 'other-ws' },
        { id: 'c1b2c3d4-1111-4111-8111-111111111111', path: renamed, title: '用户改过的标题' },
      ],
    });
    const { manager } = createManager(ctx);

    expect(await manager.changeChatDirectory('w:B1B2C3D4')).toEqual({ ok: false, reason: 'not-absolute', arg: 'w:B1B2C3D4' });
    expect(await manager.changeChatDirectory('renamed')).toMatchObject({ ok: false, reason: 'not-absolute' });
    expect(await manager.changeChatDirectory('用户改过的标题')).toMatchObject({ ok: false, reason: 'not-absolute' });
    expect(await manager.changeChatDirectory(renamed)).toMatchObject({
      ok: true,
      title: '用户改过的标题',
      path: renamed,
    });
  });

  it('相对路径拒绝且不写记录', async () => {
    const ctx = createCtx({ sessions: [] });
    const { manager } = createManager(ctx);

    expect(await manager.changeChatDirectory('a1b2')).toEqual({ ok: false, reason: 'not-absolute', arg: 'a1b2' });
    expect((await manager.currentWorkspaceInfo())?.path).toBe(`${env.home}/workspace`);
  });

  it('链接工作树目录原样作为工作目录，不折到主仓库根', async () => {
    const repo = join(env.home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const tree = join(repo, '.agents', 'worktrees', 'dsh-one');
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'dsh-one')}\n`);
    const ctx = createCtx({ workspaces: [] });
    const { manager } = createManager(ctx);

    expect(await manager.changeChatDirectory(tree)).toMatchObject({
      ok: true, path: tree, title: 'dsh-one', isNew: true,
    });
    expect(prefsStore().getDirectory(KEY)).toBe(tree);
  });

  it('绝对路径可以指向宿主还不认识的新目录', async () => {
    const fresh = join(env.home, 'brand-new');
    mkdirSync(fresh, { recursive: true });
    const ctx = createCtx({ workspaces: [] });
    const { manager } = createManager(ctx);

    const outcome = await manager.changeChatDirectory(fresh);

    expect(outcome).toMatchObject({ ok: true, isNew: true, path: fresh, title: 'brand-new' });
  });

  it('目录不存在 / 不是目录时拒绝，且不写记录', async () => {
    const file = join(env.home, 'a-file.txt');
    writeFileSync(file, 'x');
    const ctx = createCtx({ workspaces: [] });
    const { manager } = createManager(ctx);

    expect(await manager.changeChatDirectory(join(env.home, 'nope'))).toMatchObject({
      ok: false,
      reason: 'missing',
    });
    expect(await manager.changeChatDirectory(file)).toMatchObject({
      ok: false,
      reason: 'missing',
    });
    expect((await manager.currentWorkspaceInfo())?.path).toBe(`${env.home}/workspace`);
  });

  it('已有会话时也能改：当前会话不动，下一个会话落到新目录', async () => {
    const other = OTHER();
    mkdirSync(other, { recursive: true });
    prefsStore().setSessionId(KEY, 'session-a');
    const ctx = createCtx({
      withQuery: true,
      sessions: [{ id: 'session-a', cwd: WORKSPACE() }],
    });
    const { registry } = createRegistry();
    registry.resume.mockImplementation(async ({ resumeSessionId }: { resumeSessionId: string }) => {
      // session-a 能 resume；/new 铸的新 id 在盘上不存在，直接走创建分支
      if (resumeSessionId === 'session-a') return fakeHandle('session-a', WORKSPACE());
      throw new Error('session not found');
    });
    const { manager } = createManager(ctx, registry);
    await manager.getOrCreate();

    const outcome = await manager.changeChatDirectory(other);

    expect(outcome).toMatchObject({ ok: true, path: other });
    // 当前会话本身不动（消息仍进 session-a），工作区指针指向下一个会话
    expect(manager.getSessionRecord()?.sessionId).toBe('session-a');
    expect((await manager.currentWorkspaceInfo())?.path).toBe(other);

    await manager.remove(); // = /new
    await manager.getOrCreate();

    const createCall = registry.create.mock.calls.at(-1)?.[0] as { meta?: { cwd?: string } } | undefined;
    expect(createCall?.meta?.cwd).toBe(other);
  });

  it('/new 之后改工作区，下一个会话真的落在新目录', async () => {
    const other = OTHER();
    mkdirSync(other, { recursive: true });
    prefsStore().setSessionId(KEY, 'session-a');
    const ctx = createCtx({
      withQuery: true,
      sessions: [{ id: 'session-a', cwd: WORKSPACE() }],
    });
    const { registry } = createRegistry();
    registry.resume.mockImplementation(async ({ resumeSessionId }: { resumeSessionId: string }) => {
      // 老会话能 resume；/new 清掉指针后没有会话，直接走创建分支
      if (resumeSessionId === 'session-a') return fakeHandle('session-a', WORKSPACE());
      throw new Error('session not found');
    });
    const { manager } = createManager(ctx, registry);
    await manager.getOrCreate();

    await manager.remove(); // = /new

    expect(await manager.changeChatDirectory(other)).toMatchObject({ ok: true });

    await manager.getOrCreate();

    // 新会话的 meta.cwd 与工作区归属都用新目录
    const createCall = registry.create.mock.calls.at(-1)?.[0] as { meta?: { cwd?: string } } | undefined;
    expect(createCall?.meta?.cwd).toBe(other);
    expect(registryStub?.['create']).toHaveBeenCalledWith(other);
  });
});

describe('/pull 的待答问题判定', () => {
  const TARGET = 'session-pull-target';
  const events = [{ seq: 1, type: 'turn/start', data: { turn: 1 } }];

  function livePullRegistry() {
    const agent = fakeAgent(TARGET);
    const { registry } = createRegistry();
    registry.get.mockImplementation((sessionId: string) => (sessionId === TARGET ? agent : undefined));
    return { registry };
  }

  it('本进程仍持有待答问题时，即使日志已到达待答阶段也标记为可回放', async () => {
    const { registry } = livePullRegistry();
    const ctx = createCtx({
      sessions: [{ id: TARGET, cwd: WORKSPACE() }],
      withQuery: true,
      sessionEvents: { [TARGET]: events },
    });
    const hasPendingQuestion = vi.fn(() => true);
    const { manager } = createManager(ctx, registry, createLogger(), makeInteractions({ hasPendingQuestion }));

    expect(await manager.pullSnapshot(TARGET)).toEqual({ events, live: true, awaitingQuestion: true });
    expect(hasPendingQuestion).toHaveBeenCalledWith(TARGET);
  });

  it('题已交回宿主或本地已结算时，即使会话仍 live 也不再标记待答', async () => {
    const { registry } = livePullRegistry();
    const ctx = createCtx({
      sessions: [{ id: TARGET, cwd: WORKSPACE() }],
      withQuery: true,
      sessionEvents: { [TARGET]: events },
    });
    const hasPendingQuestion = vi.fn(() => false);
    const { manager } = createManager(ctx, registry, createLogger(), makeInteractions({ hasPendingQuestion }));

    expect(await manager.pullSnapshot(TARGET)).toEqual({ events, live: true, awaitingQuestion: false });
    expect(hasPendingQuestion).toHaveBeenCalledWith(TARGET);
  });

  it('冷会话不读本地待答状态', async () => {
    const ctx = createCtx({
      sessions: [{ id: TARGET, cwd: WORKSPACE() }],
      withQuery: true,
      sessionEvents: { [TARGET]: events },
    });
    const hasPendingQuestion = vi.fn(() => true);
    const { manager } = createManager(ctx, createRegistry().registry, createLogger(), makeInteractions({ hasPendingQuestion }));

    expect(await manager.pullSnapshot(TARGET)).toEqual({ events, live: false, awaitingQuestion: false });
    expect(hasPendingQuestion).not.toHaveBeenCalled();
  });
});

describe('多会话：已获取集合 / /to / 切走不释放', () => {
  const TARGET = 'session-live-target';

  /** 造一个 live agent，并让 registry.get 只命中指定 id */
  function liveRegistry(id = TARGET) {
    const agent = fakeAgent(id);
    const { registry, handles } = createRegistry();
    registry.get.mockImplementation((sessionId: string) => (sessionId === id ? agent : undefined));
    return { agent, registry, handles };
  }

  it('/to 获取 live 会话：加入已获取集合、不改 current、没有 handle', async () => {
    const { agent, registry } = liveRegistry();
    const ctx = createCtx({ sessions: [{ id: 'session-current', cwd: WORKSPACE() }] });
    const { manager } = createManager(ctx, registry);

    const current = await manager.getOrCreate();
    const outcome = await manager.sendTo(TARGET, '继续');

    expect(outcome).toEqual({ ok: true, kind: 'sent', sessionId: TARGET });
    expect(agent.followup).toHaveBeenCalledTimes(1);
    const acquired = manager.findBySessionId(TARGET);
    expect(acquired).toBeDefined();
    expect(acquired?.handle).toBeUndefined();
    expect(manager.getSessionRecord()?.sessionId).toBe(current.sessionId);
  });

  it('/to 目标还没打开时先接回来再发，不改 current', async () => {
    const { registry } = createRegistry();
    const ctx = createCtx({
      sessions: [{ id: 'session-current', cwd: WORKSPACE() }, { id: 'session-cold', cwd: WORKSPACE() }],
    });
    const { manager } = createManager(ctx, registry);

    const current = await manager.getOrCreate();
    const outcome = await manager.sendTo('session-cold', '接着改');

    expect(outcome).toEqual({ ok: true, kind: 'sent', sessionId: 'session-cold' });
    expect(registry.resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: 'session-cold' }));
    const acquired = manager.findBySessionId('session-cold');
    expect(acquired).toBeDefined();
    expect(acquired?.agent.followup).toHaveBeenCalledTimes(1);
    // 回复别的会话不改「当前会话」
    expect(manager.getSessionRecord()?.sessionId).toBe(current.sessionId);
  });

  it('/to 目标不在盘上时回 not-found，不创建记录', async () => {
    const ctx = createCtx({ sessions: [] });
    const { manager } = createManager(ctx);

    const outcome = await manager.sendTo('session-cold', 'hi');

    expect(outcome).toMatchObject({ ok: false, reason: 'not-found' });
    expect(manager.findBySessionId('session-cold')).toBeUndefined();
    expect(manager.size).toBe(0);
  });

  it('/to 目标已归档时拒发，不替人取消归档', async () => {
    const { registry } = createRegistry();
    const ctx = createCtx({
      sessions: [{ id: 'session-archived', cwd: WORKSPACE() }],
      archived: ['session-archived'],
    });
    const { manager } = createManager(ctx, registry);

    const outcome = await manager.sendTo('session-archived', 'hi');

    expect(outcome).toMatchObject({ ok: false, reason: 'archived' });
    expect(archivedIds.has('session-archived')).toBe(true);
    expect(registry.resume).not.toHaveBeenCalled();
    expect(manager.size).toBe(0);
  });

  it('/to 目标在等答案时走答案通道，不再 followup', async () => {
    const { agent, registry } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    const answer = vi.fn(() => true);
    const interactions = makeInteractions({ hasPendingQuestion: () => true, answerQuestion: answer });
    const { manager } = createManager(ctx, registry, createLogger(), interactions);

    const outcome = await manager.sendTo(TARGET, 'B');

    expect(outcome).toEqual({ ok: true, kind: 'answered', sessionId: TARGET });
    expect(answer).toHaveBeenCalledWith(TARGET, 'B');
    expect(agent.followup).not.toHaveBeenCalled();
  });

  it('/to 空文本 + 待答问题 → 进入回答模式', async () => {
    const { registry } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    const answer = vi.fn(() => true);
    const interactions = makeInteractions({ hasPendingQuestion: () => true, answerQuestion: answer });
    const { manager } = createManager(ctx, registry, createLogger(), interactions);

    const outcome = await manager.sendTo(TARGET, '');

    expect(outcome).toEqual({ ok: true, kind: 'answer-mode', sessionId: TARGET });
    expect(manager.tryAnswer('2')).toBe(true);
    expect(answer).toHaveBeenCalledWith(TARGET, '2');
  });

  it('tryAnswer 在待答项消失后不再消费回答', async () => {
    const { registry } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    let pending = true;
    const answer = vi.fn(() => true);
    const interactions = makeInteractions({ hasPendingQuestion: () => pending, answerQuestion: answer });
    const { manager } = createManager(ctx, registry, createLogger(), interactions);

    await manager.sendTo(TARGET, '');
    pending = false;
    expect(manager.tryAnswer('2')).toBe(false);
    expect(answer).not.toHaveBeenCalledWith(TARGET, '2');
  });

  it('confirmAction：有当前会话时先发确认，确认时再执行闭包', async () => {
    const { registry } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    const offerConfirmation = vi.fn();
    const interactions = makeInteractions({ offerConfirmation });
    const { manager } = createManager(ctx, registry, createLogger(), interactions);
    await manager.getOrCreate();
    const run = vi.fn(async () => '✅ 已执行');

    await expect(manager.confirmAction('reset', run)).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(offerConfirmation).toHaveBeenCalledWith('reset', expect.any(Function));

    const wrapped = offerConfirmation.mock.calls[0]![1] as () => Promise<string>;
    await expect(wrapped()).resolves.toBe('✅ 已执行');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('confirmAction：没有当前会话且没有已获取会话时也先发确认，确认后再执行', async () => {
    const { registry } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    const offerConfirmation = vi.fn();
    const interactions = makeInteractions({ offerConfirmation });
    const { manager } = createManager(ctx, registry, createLogger(), interactions);
    const run = vi.fn(async () => '✅ 已执行');

    await expect(manager.confirmAction('reset', run)).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(offerConfirmation).toHaveBeenCalledWith('reset', expect.any(Function));

    const wrapped = offerConfirmation.mock.calls[0]![1] as () => Promise<string>;
    await expect(wrapped()).resolves.toBe('✅ 已执行');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('confirmAction：没有当前会话但有已获取会话时 reset-all 仍需确认', async () => {
    const { registry } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    const offerConfirmation = vi.fn();
    const interactions = makeInteractions({ offerConfirmation });
    const { manager } = createManager(ctx, registry, createLogger(), interactions);
    await manager.sendTo(TARGET, 'hi');
    const run = vi.fn(async () => '✅ 已执行');

    await expect(manager.confirmAction('reset-all', run)).resolves.toBeUndefined();
    expect(offerConfirmation).toHaveBeenCalledWith('reset-all', expect.any(Function));
    expect(run).not.toHaveBeenCalled();
  });

  it('confirmAction：会话在点确认前被换掉时拒绝执行', async () => {
    const { registry } = liveRegistry();
    const ctx = createCtx({ sessions: [{ id: TARGET, cwd: WORKSPACE() }] });
    const offerConfirmation = vi.fn();
    const interactions = makeInteractions({ offerConfirmation });
    const { manager } = createManager(ctx, registry, createLogger(), interactions);
    await manager.getOrCreate();
    const run = vi.fn(async () => '✅ 已执行');

    await manager.confirmAction('reset', run);
    expect(offerConfirmation).toHaveBeenCalledWith('reset', expect.any(Function));
    await manager.switchSession(TARGET);
    const wrapped = offerConfirmation.mock.calls[0]![1] as () => Promise<string>;

    await expect(wrapped()).resolves.toBe('⚠️ 当前会话已变化，重新发一次命令。');
    expect(run).not.toHaveBeenCalled();
  });

  it('/sessions resume 到已获取会话：只改指针，不再 resume/dispose', async () => {
    const { registry, handles } = liveRegistry();
    const ctx = createCtx({ sessions: [{ id: TARGET, cwd: WORKSPACE() }] });
    const { manager } = createManager(ctx, registry);

    const first = await manager.getOrCreate();
    await manager.sendTo(TARGET, 'hi');
    registry.resume.mockClear();

    const outcome = await manager.switchSession(TARGET);

    expect(outcome).toEqual({ ok: true });
    expect(registry.resume).not.toHaveBeenCalled();
    expect(first.handle?.dispose).not.toHaveBeenCalled();
    expect(manager.findBySessionId(first.sessionId)).toBe(first);
    expect(manager.getSessionRecord()?.sessionId).toBe(TARGET);
    expect(handles).toHaveLength(1); // 首次 getOrCreate 创建的那个，仍在
  });


  it('卸载：只 dispose 自己创建的 agent，借来的只丢引用', async () => {
    const { agent, registry, handles } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    const { manager } = createManager(ctx, registry);

    await manager.getOrCreate();
    await manager.sendTo(TARGET, 'hi');
    await manager.disposeAll();

    expect(handles[0]?.dispose).toHaveBeenCalled();
    expect(agent.cancel).not.toHaveBeenCalled();
    expect(manager.size).toBe(0);
  });

  it('卸载时借来的会话交还挂起项，不停掉它的轮次', async () => {
    const { agent, registry, handles } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    const handoffPending = vi.fn();
    const cancelPending = vi.fn();
    const interactions = makeInteractions({ handoffPending, cancelPending });
    const { manager } = createManager(ctx, registry, createLogger(), interactions);

    await manager.getOrCreate();
    await manager.sendTo(TARGET, 'hi');

    await manager.disposeAll();

    expect(handoffPending).toHaveBeenCalledWith(TARGET);
    expect(cancelPending).not.toHaveBeenCalledWith(TARGET);
    expect(agent.cancel).not.toHaveBeenCalled();
    expect(handles[0]?.dispose).toHaveBeenCalled();
  });

  it('releaseAll：摘掉全部引用并清指针，不 cancel 不 dispose', async () => {
    const { agent, registry, handles } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    const handoffPending = vi.fn();
    const cancelPending = vi.fn();
    const interactions = makeInteractions({ handoffPending, cancelPending });
    const { manager } = createManager(ctx, registry, createLogger(), interactions);

    await manager.getOrCreate();
    await manager.sendTo(TARGET, 'hi');

    manager.releaseAll('gateway');

    expect(manager.size).toBe(0);
    expect(manager.findBySessionId(TARGET)).toBeUndefined();
    expect(manager.getSessionRecord()).toBeUndefined();
    expect(persistedId()).toBeUndefined();
    expect(handoffPending).toHaveBeenCalledWith(TARGET);
    expect(cancelPending).not.toHaveBeenCalled();
    expect(agent.cancel).not.toHaveBeenCalled();
    expect(handles[0]?.dispose).not.toHaveBeenCalled();
  });

  it('外部把同一 id 换成另一个 agent：旧记录被摘掉，不再转发', async () => {
    const { registry } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    const { manager } = createManager(ctx, registry);
    await manager.sendTo(TARGET, 'hi');
    expect(manager.findBySessionId(TARGET)).toBeDefined();

    // 宿主用同一个 sessionId 重开了另一个 agent
    const replacement = fakeAgent(TARGET);
    registry.get.mockImplementation(() => replacement);

    expect(manager.findBySessionId(TARGET)).toBeUndefined();
    expect(manager.size).toBe(0);
  });

  it('stopAllActivity 中止所有 running 会话，清掉待答状态', async () => {
    const { agent, registry } = liveRegistry();
    const ctx = createCtx({ sessions: [{ id: 'session-current', cwd: WORKSPACE() }] });
    const cancelPending = vi.fn();
    const interactions = makeInteractions({ cancelPending });
    const { manager } = createManager(ctx, registry, createLogger(), interactions);
    const current = await manager.getOrCreate();
    await manager.sendTo(TARGET, 'hi');
    Object.assign(agent, { status: 'running' });
    Object.assign(current.agent, { status: 'running' });

    const outcome = manager.stopAllActivity();

    expect([...outcome.cancelled].sort()).toEqual([TARGET, current.sessionId].sort());
    expect(outcome.jobs).toBe(0);
    expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' });
    expect(current.agent.cancel).toHaveBeenCalledWith({ kind: 'user' });
    expect(cancelPending).toHaveBeenCalledWith(TARGET);
    expect(cancelPending).toHaveBeenCalledWith(current.sessionId);
  });

  it('stopAllActivity 不碰 idle 会话', async () => {
    const { agent, registry } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    const { manager } = createManager(ctx, registry);
    await manager.sendTo(TARGET, 'hi');
    Object.assign(agent, { status: 'idle' });

    expect(manager.stopAllActivity()).toEqual({ cancelled: [], jobs: 0 });
    expect(agent.cancel).not.toHaveBeenCalled();
  });

  it('resetCurrentSession 停掉当前 owned 会话并清空指针，其它已获取会话不动', async () => {
    const { registry } = liveRegistry();
    const ctx = createCtx({ sessions: [{ id: 'session-current', cwd: WORKSPACE() }] });
    const cancelPending = vi.fn();
    const interactions = makeInteractions({ cancelPending });
    const { manager } = createManager(ctx, registry, createLogger(), interactions);
    const current = await manager.getOrCreate();
    await manager.sendTo(TARGET, 'hi');

    const stopped = await manager.resetCurrentSession();

    expect(stopped).toBe(true);
    expect(current.agent.cancel).toHaveBeenCalledWith({ kind: 'user' });
    expect(current.handle?.dispose).toHaveBeenCalled();
    expect(manager.findBySessionId(current.sessionId)).toBeUndefined();
    expect(manager.findBySessionId(TARGET)).toBeDefined();
    expect(manager.currentSessionId()).toBeUndefined();
    expect(manager.getSessionRecord()).toBeUndefined();
    expect(cancelPending).toHaveBeenCalledWith(current.sessionId);
  });

  it('resetCurrentSession 对借来的当前会话只 cancel，不 dispose', async () => {
    prefsStore().setSessionId(KEY, TARGET);
    const { agent, registry } = liveRegistry();
    const ctx = createCtx({ sessions: [] });
    const { manager } = createManager(ctx, registry);
    const record = await manager.getOrCreate();
    expect(record.handle).toBeUndefined();

    const stopped = await manager.resetCurrentSession();

    expect(stopped).toBe(true);
    expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' });
    expect(manager.findBySessionId(TARGET)).toBeUndefined();
  });

  it('resetCurrentSession 没有当前会话时保持空指针', async () => {
    const ctx = createCtx({ sessions: [] });
    const { manager } = createManager(ctx);
    expect(manager.currentSessionId()).toBeUndefined();

    expect(await manager.resetCurrentSession()).toBe(false);
    expect(manager.currentSessionId()).toBeUndefined();
  });

  it('resetAllSessions 停掉 owned 与借来的全部会话，并清空指针', async () => {
    const { agent, registry } = liveRegistry();
    const ctx = createCtx({ sessions: [{ id: 'session-current', cwd: WORKSPACE() }] });
    const { manager } = createManager(ctx, registry);
    const current = await manager.getOrCreate();
    await manager.sendTo(TARGET, 'hi');

    const stopped = await manager.resetAllSessions();

    expect(stopped).toBe(2);
    expect(current.agent.cancel).toHaveBeenCalledWith({ kind: 'user' });
    expect(current.handle?.dispose).toHaveBeenCalled();
    expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' });
    expect(manager.size).toBe(0);
    expect(manager.currentSessionId()).toBeUndefined();
    expect(manager.getSessionRecord()).toBeUndefined();
  });

  it('resetAllSessions 没有已获取会话时返回 0', async () => {
    const ctx = createCtx({ sessions: [] });
    const { manager } = createManager(ctx);

    expect(await manager.resetAllSessions()).toBe(0);
    expect(manager.size).toBe(0);
  });
});

describe('会话改名', () => {
  const TARGET = 'session-rename-target';

  it('renameSessionWithOpen 冷会话先接回来再改名，不切当前指针', async () => {
    const rename = vi.fn(() => ({ title: '背景会话' }));
    const ctx = createCtx({ sessions: [{ id: TARGET, cwd: WORKSPACE() }], sessionTitle: { rename } });
    const { manager, registry } = createManager(ctx);

    const outcome = await manager.renameSessionWithOpen(TARGET, ' 背景会话 ');

    expect(outcome).toEqual({ ok: true, title: '背景会话' });
    expect(registry.resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: TARGET }));
    expect(rename).toHaveBeenCalledWith(expect.objectContaining({ id: TARGET }), '背景会话');
    expect(manager.currentSessionId()).toBeUndefined();
    expect(manager.hasCurrentSession()).toBe(false);
  });

  it('空白标题不接回，直接 invalid', async () => {
    const rename = vi.fn(() => ({ title: 'x' }));
    const ctx = createCtx({ sessions: [{ id: TARGET, cwd: WORKSPACE() }], sessionTitle: { rename } });
    const { manager, registry } = createManager(ctx);

    expect(await manager.renameSessionWithOpen(TARGET, '   '))
      .toMatchObject({ ok: false, reason: 'invalid' });
    expect(registry.resume).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(manager.currentSessionId()).toBeUndefined();
  });

  it('已归档的会话原样交回 archived，不替人取消归档', async () => {
    const rename = vi.fn(() => ({ title: 'x' }));
    const ctx = createCtx({ sessions: [{ id: TARGET, cwd: WORKSPACE() }], archived: [TARGET], sessionTitle: { rename } });
    const { manager, registry } = createManager(ctx);

    expect(await manager.renameSessionWithOpen(TARGET, '新名字')).toEqual({ ok: false, reason: 'archived' });
    expect(registry.resume).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(manager.currentSessionId()).toBeUndefined();
  });

  it('被别的客户端占着时交回 locked，不写标题', async () => {
    const rename = vi.fn(() => ({ title: 'x' }));
    const ctx = createCtx({ sessions: [{ id: TARGET, cwd: WORKSPACE() }], sessionTitle: { rename } });
    const { manager, registry } = createManager(ctx);
    registry.resume.mockRejectedValueOnce(new Error('ownership taken by web'));

    expect(await manager.renameSessionWithOpen(TARGET, '新名字')).toEqual({ ok: false, reason: 'locked' });
    expect(rename).not.toHaveBeenCalled();
    expect(manager.currentSessionId()).toBeUndefined();
  });

  it('renameSession 按 id 改已获取会话；不在集合里时 no-session', async () => {
    const rename = vi.fn(() => ({ title: '背景会话' }));
    const targetAgent = fakeAgent(TARGET);
    const { registry } = createRegistry();
    registry.get.mockImplementation((sessionId: string) => (sessionId === TARGET ? targetAgent : undefined));
    const ctx = createCtx({ sessionTitle: { rename } });
    const { manager } = createManager(ctx, registry);
    const sent = await manager.sendTo(TARGET, 'hi');
    expect(sent.ok).toBe(true);

    expect(manager.renameSession(TARGET, '背景会话')).toEqual({ ok: true, title: '背景会话' });
    expect(rename).toHaveBeenCalledWith(targetAgent.session, '背景会话');
    expect(manager.renameSession('session-absent', 'x')).toEqual({ ok: false, reason: 'no-session' });
  });
});

describe('unarchiveSession', () => {
  it('把 id 从归档集里去掉', async () => {
    const id = 'session-back';
    const ctx = createCtx({ sessions: [{ id, cwd: WORKSPACE() }], archived: [id] });
    const { manager } = createManager(ctx);

    const outcome = await manager.unarchiveSession(id);

    expect(outcome.ok).toBe(true);
    expect(archivedIds.has(id)).toBe(false);
  });

});
