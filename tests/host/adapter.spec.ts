import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHostAdapter } from '../../src/host/adapter.ts';

/** 最小 ctx：服务直接挂在 ctx 上（宿主已通过 inject 保证存在） */
function makeCtx(services: Record<string, unknown> = {}) {
  return { get: (name: string) => services[name], ...services } as never;
}

/** 宿主建树成功后写入原始日志的持久化插件记录（真实形状见 session.v4 日志） */
function createdWorktreeEvent(overrides: Record<string, unknown> = {}) {
  return {
    type: 'plugin:worktree/created',
    seq: 16,
    time: 1,
    ignorable: true,
    data: { path: '/repo/.agents/worktrees/w1', branch: 'w1', baseCommit: 'fcd5dcd', repositoryRoot: '/repo' },
    ...overrides,
  };
}

describe('host adapter', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('投影读取：仅对活会话读 getProjections，缺失、失败和解绑都不冒充状态', () => {
    const session = { header: { id: 's1' } };
    let live = true;
    const getProjections = vi.fn(() => ({ values: {}, meta: { team: { error: true } } }));
    const adapter = createHostAdapter(makeCtx({
      agents: { get: () => (live ? { id: 'a1', session } : undefined) },
      sessionProjections: { getProjections },
    }));

    expect(adapter.sessionProjections().projection('s1', 'team')).toBeUndefined();
    expect(getProjections).toHaveBeenCalledWith(session, ['team']);
    expect(adapter.sessionProjections().projection('s1', 'todos')).toBeUndefined();

    live = false;
    getProjections.mockClear();
    expect(adapter.sessionProjections().projection('s1', 'todos')).toBeUndefined();
    expect(getProjections).not.toHaveBeenCalled();
  });

  it('投影读取：工作树只把宿主发布的数组还原成日志状态', () => {
    const created = [{ worktree: { path: '/w', branch: 'b' }, owned: true }];
    const values = { worktree: created };
    const adapter = createHostAdapter(makeCtx({
      agents: { get: () => ({ id: 'a1', session: { id: 's1' } }) },
      sessionProjections: { getProjections: () => ({ values }) },
    }));

    expect(adapter.sessionProjections().projection('s1', 'worktree')).toEqual({ created });
    values.worktree = { created } as never;
    expect(adapter.sessionProjections().projection('s1', 'worktree')).toBeUndefined();
  });

  it('投影读取：模型选择从最近与下一次选择还原待定状态', () => {
    let selected: unknown;
    const adapter = createHostAdapter(makeCtx({
      agents: { get: () => ({ id: 'a1', session: { id: 's1' } }) },
      sessionProjections: {
        getProjections: () => ({
          values: { modelSelection: selected },
        }),
      },
    }));
    const a = { provider: 'p', model: 'a' };
    const b = { provider: 'p', model: 'b', reasoningEffort: 'high' };
    const selections: Record<string, unknown> = {
      pending: { lastUsed: a, next: b },
      effort: { lastUsed: a, next: { ...a, reasoningEffort: 'low' } },
      settled: { lastUsed: b, next: b },
      initial: { lastUsed: null, next: a },
      empty: { lastUsed: null, next: null },
    };

    selected = selections.pending;
    expect(adapter.sessionProjections().projection('s1', 'modelSelection')).toEqual({ lastUsed: a, pending: b });
    selected = selections.effort;
    expect(adapter.sessionProjections().projection('s1', 'modelSelection')).toEqual({
      lastUsed: a,
      pending: { ...a, reasoningEffort: 'low' },
    });
    selected = selections.settled;
    expect(adapter.sessionProjections().projection('s1', 'modelSelection')).toEqual({ lastUsed: b, pending: null });
    selected = selections.initial;
    expect(adapter.sessionProjections().projection('s1', 'modelSelection')).toEqual({ lastUsed: null, pending: a });
    selected = selections.empty;
    expect(adapter.sessionProjections().projection('s1', 'modelSelection')).toEqual({ lastUsed: null, pending: null });
  });

  it('sessionEvents：异步读取宿主会话事件', async () => {
    const events = [{ type: 'a', seq: 0 }];
    const adapter = createHostAdapter(makeCtx({
      agents: { get: () => ({ session: { readEvents: async () => events } }) },
    }));
    expect(await adapter.sessionEvents('s1')).toBe(events);
  });

  it('sessionHeader：取 stat().header（agentPreset 在 header 顶层）', async () => {
    const header = { id: 's1', agentPreset: 'coder' };
    const adapter = createHostAdapter(makeCtx({ sessionPersistence: { stat: async () => ({ header }) } }));
    expect(await adapter.sessionHeader('s1')).toBe(header);
  });

  it('sessionHeader：会话不存在（stat → undefined）或读取失败均返回 undefined（不抛）', async () => {
    const absent = createHostAdapter(makeCtx({ sessionPersistence: { stat: async () => undefined } }));
    expect(await absent.sessionHeader('s1')).toBeUndefined();

    const failing = createHostAdapter(makeCtx({
      sessionPersistence: { stat: async () => { throw new Error('EIO'); } },
    }));
    expect(await failing.sessionHeader('s1')).toBeUndefined();
  });

  it('sessionExists：stat 返回快照 → true，返回 undefined → false', async () => {
    const present = createHostAdapter(makeCtx({ sessionPersistence: { stat: async () => ({ header: { id: 's1' } }) } }));
    expect(await present.sessionExists('s1')).toBe(true);

    const absent = createHostAdapter(makeCtx({ sessionPersistence: { stat: async () => undefined } }));
    expect(await absent.sessionExists('s1')).toBe(false);
  });

  it('sessionExists：后端故障照常抛出（求证失败 ≠ 不存在）', async () => {
    const adapter = createHostAdapter(makeCtx({
      sessionPersistence: { stat: async () => { throw new Error('EIO: backend unavailable'); } },
    }));
    await expect(adapter.sessionExists('s1')).rejects.toThrow(/EIO/);
  });

  it('capabilities 固定列出必需服务', () => {
    const adapter = createHostAdapter(makeCtx());
    expect(adapter.capabilities).toEqual(expect.arrayContaining([
      'sessionPersistence.stat',
      'sessionQuery',
      'sessionTitle.rename',
    ]));
    expect(adapter.capabilities).not.toContain('workspaceRegistry');
  });

  it('listSessions：合并 sessionController.list 的 updatedAt 与 blank（Web 侧栏同一份摘要）', async () => {
    const adapter = createHostAdapter(makeCtx({
      sessionQuery: {
        listSessions: async () => [
          { header: { id: 'a', cwd: '/w', createdAt: 100 }, live: false },
          { header: { id: 'b', cwd: '/w', createdAt: 200 }, live: false },
        ],
      },
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: 'a', updatedAt: 900, blank: true },
            { sessionId: 'b', updatedAt: 200, blank: false },
          ],
        }),
      },
    }));

    const sessions = await adapter.listSessions();

    expect(sessions.map((session) => [session.id, session.createdAt, session.updatedAt, session.blank])).toEqual([
      ['a', 100, 900, true],
      ['b', 200, 200, false],
    ]);
  });

  it('listSessions：摘要的 title / worktree 投影直接带出，缺值或非预期类型保持未知留给补读', async () => {
    const adapter = createHostAdapter(makeCtx({
      sessionQuery: {
        listSessions: async () => [
          { header: { id: 'a', cwd: '/w', createdAt: 100 }, live: false },
          { header: { id: 'b', cwd: '/w', createdAt: 100 }, live: false },
          { header: { id: 'c', cwd: '/w', createdAt: 100 }, live: false },
        ],
      },
      sessionController: {
        list: async () => ({
          items: [
            {
              sessionId: 'a',
              updatedAt: 900,
              blank: false,
              projections: { values: { title: '修会话列表', worktree: [{ owned: true }] } },
            },
            { sessionId: 'b', updatedAt: 100, blank: false },
            { sessionId: 'c', updatedAt: 100, blank: false, projections: { values: { title: null, worktree: [] } } },
          ],
        }),
      },
    }));

    const [a, b, c] = await adapter.listSessions();
    expect(a).toMatchObject({ title: '修会话列表', worktree: true });
    expect(b.title).toBeUndefined();
    expect(b.worktree).toBeUndefined();
    expect(c.title).toBeUndefined();
    expect(c.worktree).toBe(false);
  });

  it('listSessions：摘要投影形状不符记 warn 并按未知处理，正常缺席不记 warn', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const header = (id: string) => ({ header: { id, cwd: '/w', createdAt: 100 }, live: false });
    const adapter = createHostAdapter(makeCtx({
      sessionQuery: { listSessions: async () => [header('a'), header('b'), header('c'), header('d')] },
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: 'a', updatedAt: 100, projections: { values: { title: 42, worktree: 'yes' } } },
            { sessionId: 'b', updatedAt: 100, projections: { values: { title: { text: 'x' } } } },
            { sessionId: 'c', updatedAt: 100, projections: { values: { title: null, worktree: null } } },
            { sessionId: 'd', updatedAt: 100 },
          ],
        }),
      },
    }), logger);

    const listed = await adapter.listSessions();
    expect(listed.map((session) => [session.id, session.title, session.worktree])).toEqual([
      ['a', undefined, undefined],
      ['b', undefined, undefined],
      ['c', undefined, undefined],
      ['d', undefined, undefined],
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = logger.warn.mock.calls[0]?.[0] as string;
    expect(message).toContain('a.title(number)');
    expect(message).toContain('a.worktree(string)');
    expect(message).toContain('b.title(object)');
    expect(message).toContain('c.worktree(null)');
    expect(message).not.toContain('c.title');
    expect(message).not.toContain('d.');
  });

  it('listSessions：sessionController 缺失或抛错时 updatedAt 回退成 createdAt，blank 为 false', async () => {
    const query = {
      listSessions: async () => [{ header: { id: 'a', cwd: '/w', createdAt: 100 }, live: false }],
    };
    const withoutController = createHostAdapter(makeCtx({ sessionQuery: query }));
    expect((await withoutController.listSessions())[0]).toMatchObject({ updatedAt: 100, blank: false });

    const failing = createHostAdapter(makeCtx({
      sessionQuery: query,
      sessionController: { list: async () => { throw new Error('EIO'); } },
    }));
    expect((await failing.listSessions())[0]).toMatchObject({ updatedAt: 100, blank: false });
  });

  it('sessionController.list 整体抛错：整页摘要缺席，标题与工作树由日志回退补齐（不经过 controller）', async () => {
    const adapter = createHostAdapter(makeCtx({
      sessionQuery: {
        listSessions: async () => [
          { header: { id: 'a', cwd: '/w', createdAt: 100 }, live: false },
          { header: { id: 'b', cwd: '/w', createdAt: 100 }, live: false },
        ],
        readTitleSnapshots: async (ids: readonly string[]) => ids.map((sessionId) => ({
          sessionId,
          status: 'fulfilled',
          value: { title: { title: `标题-${sessionId}` } },
        })),
        readSession: async () => ({ events: [createdWorktreeEvent()] }),
      },
      sessionController: { list: async () => { throw new Error('EIO'); } },
    }));

    const listed = await adapter.listSessions();
    expect(listed.map((session) => [session.id, session.title, session.worktree, session.updatedAt, session.blank])).toEqual([
      ['a', undefined, undefined, 100, false],
      ['b', undefined, undefined, 100, false],
    ]);

    // 回退路径只依赖 sessionQuery（原始日志 / 原始事件折标题），与 controller 无关
    expect([...(await adapter.sessionTitles(['a', 'b']))]).toEqual([['a', '标题-a'], ['b', '标题-b']]);
    expect([...(await adapter.sessionWorktrees(['a', 'b']))]).toEqual([['a', true], ['b', true]]);
  });

  it('listSessions：sessionController 在 apply 之后才注册时也用上活跃时间（使用点现查）', async () => {
    const services: Record<string, unknown> = {
      sessionQuery: { listSessions: async () => [{ header: { id: 'a', cwd: '/w', createdAt: 100 }, live: false }] },
    };
    const adapter = createHostAdapter(makeCtx(services));

    services.sessionController = { list: async () => ({ items: [{ sessionId: 'a', updatedAt: 900 }] }) };

    expect((await adapter.listSessions())[0]).toMatchObject({ updatedAt: 900 });
  });

  it('listSessions：sessionController 未注入（属性访问即抛）时同样回退', async () => {
    const ctx = makeCtx({
      sessionQuery: { listSessions: async () => [{ header: { id: 'a', cwd: '/w', createdAt: 100 }, live: false }] },
    }) as unknown as Record<string, unknown>;
    Object.defineProperty(ctx, 'sessionController', {
      get() { throw new Error('service not injected'); },
      configurable: true,
    });

    const adapter = createHostAdapter(ctx as never);
    expect((await adapter.listSessions())[0]).toMatchObject({ updatedAt: 100, blank: false });
  });

  it('listSessions：后端故障不抛错，记日志并返回空数组', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const adapter = createHostAdapter(makeCtx({
      sessionQuery: { listSessions: async () => { throw new Error('EIO'); } },
    }), logger);

    await expect(adapter.listSessions()).resolves.toEqual([]);
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('会话归档（workspaceRegistry）', () => {
  function makeRegistry(over: Record<string, unknown> = {}) {
    return {
      create: vi.fn(async () => ({ id: 'w-proj', defaultEnvironmentId: 'env-proj', attachSession: async () => {} })),
      list: vi.fn(() => []),
      environments: { mainDirectory: vi.fn(() => '/proj') },
      resolveBySession: vi.fn(() => undefined),
      archivedSessionIds: ['session-a'],
      archiveSession: vi.fn(async () => {}),
      unarchiveSession: vi.fn(async () => {}),
      ...over,
    };
  }

  it('archiveSession 带 stopActivity 调宿主（先停工作再写归档集）', async () => {
    const registry = makeRegistry();
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }));

    expect(await adapter.archiveSession('session-x')).toEqual({ ok: true });
    expect(registry.archiveSession).toHaveBeenCalledWith('session-x', { stopActivity: true });
  });

  it('archivedSessionIds / pinnedSessionIds 返回 Set', () => {
    const adapter = createHostAdapter(makeCtx({
      workspaceRegistry: makeRegistry({ pinnedSessionIds: ['session-p'] }),
    }));
    expect([...adapter.archivedSessionIds()]).toEqual(['session-a']);
    expect([...adapter.pinnedSessionIds()]).toEqual(['session-p']);
  });

  it('未知会话 → not-found（按错误名识别，不依赖 instanceof）', async () => {
    const error = new Error('no such session');
    error.name = 'WorkspaceUnknownSessionError';
    const registry = makeRegistry({ archiveSession: vi.fn(async () => { throw error; }) });
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }));

    const outcome = await adapter.archiveSession('session-x');

    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.reason).toBe('not-found');
  });

  it('会话仍活跃 → busy', async () => {
    const error = new Error('the session is active (generating)');
    error.name = 'WorkspaceActiveSessionError';
    const registry = makeRegistry({ archiveSession: vi.fn(async () => { throw error; }) });
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }));

    const outcome = await adapter.archiveSession('session-x');

    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.reason).toBe('busy');
  });

  it('其它宿主错误 → failed，并保留原始文案', async () => {
    const registry = makeRegistry({ archiveSession: vi.fn(async () => { throw new Error('EIO'); }) });
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }));

    const outcome = await adapter.archiveSession('session-x');

    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.reason).toBe('failed');
    expect(outcome.ok === false && outcome.message).toBe('EIO');
  });

  it('unarchiveSession 成功返回 ok', async () => {
    const registry = makeRegistry();
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }));
    expect(await adapter.unarchiveSession('session-x')).toEqual({ ok: true });
    expect(registry.unarchiveSession).toHaveBeenCalledWith('session-x');
  });
});

describe('workspaceRegistry 可选', () => {
  it('服务缺失：无分组能力、列表为空、归档回 unavailable、集合为空', async () => {
    const adapter = createHostAdapter(makeCtx({
      workingDirectory: { defaultDirectory: '/ws' },
    }));

    expect(adapter.workspaceRegistry()).toBeUndefined();
    expect(adapter.capabilities).not.toContain('workspaceRegistry');
    expect(adapter.workspaceList()).toEqual([]);
    expect(adapter.defaultWorkspacePath()).toBe('/ws');
    expect(adapter.archivedSessionIds().size).toBe(0);
    expect(adapter.pinnedSessionIds().size).toBe(0);
    expect(await adapter.archiveSession('s1')).toEqual({ ok: false, reason: 'unavailable' });
    expect(await adapter.unarchiveSession('s1')).toEqual({ ok: false, reason: 'unavailable' });
    await expect(adapter.attachSessionToWorkspace('s1', '/proj')).resolves.toBeUndefined();
  });

  it('属性访问即抛（Cordis 未注入）时同样按缺失处理', async () => {
    const ctx = makeCtx() as unknown as Record<string, unknown>;
    Object.defineProperty(ctx, 'workspaceRegistry', {
      get() { throw new Error('service not injected'); },
      configurable: true,
    });

    const adapter = createHostAdapter(ctx as never);
    expect(adapter.workspaceRegistry()).toBeUndefined();
    expect(adapter.workspaceList()).toEqual([]);
    expect(await adapter.archiveSession('s1')).toMatchObject({ reason: 'unavailable' });
  });

  it('服务只能经 ctx.get 拿到（属性访问抛错）时仍按已提供处理', async () => {
    const registry = {
      archivedSessionIds: ['s1'],
      pinnedSessionIds: ['s2'],
      list: () => [],
      environments: { mainDirectory: () => '' },
    };
    const ctx = makeCtx() as unknown as Record<string, unknown>;
    ctx.get = (name: string) => (name === 'workspaceRegistry' ? registry : undefined);
    Object.defineProperty(ctx, 'workspaceRegistry', {
      get() { throw new Error('cannot get property "workspaceRegistry" without inject'); },
      configurable: true,
    });

    const adapter = createHostAdapter(ctx as never);
    expect(adapter.workspaceRegistry()).toBe(registry);
    expect(adapter.capabilities).toContain('workspaceRegistry');
    expect([...adapter.archivedSessionIds()]).toEqual(['s1']);
  });

  it('服务在插件 apply 之后才注册：构造期缺失，之后每次现读应生效', async () => {
    const services: Record<string, unknown> = {};
    const adapter = createHostAdapter(makeCtx(services));
    expect(adapter.workspaceRegistry()).toBeUndefined();
    expect(await adapter.archiveSession('s1')).toMatchObject({ ok: false, reason: 'unavailable' });

    // 组合包可能晚于插件 apply 才提供 workspaceRegistry
    const registry = {
      archivedSessionIds: ['s1'],
      pinnedSessionIds: [],
      list: () => [],
      environments: { mainDirectory: () => '/proj' },
      archiveSession: vi.fn(async () => {}),
      unarchiveSession: vi.fn(async () => {}),
      create: vi.fn(async () => ({ id: 'w-proj', defaultEnvironmentId: 'env-proj', attachSession: async () => {} })),
    };
    services.workspaceRegistry = registry;

    expect(adapter.workspaceRegistry()).toBe(registry);
    expect(adapter.capabilities).toContain('workspaceRegistry');
    expect(await adapter.archiveSession('s1')).toEqual({ ok: true });
    expect(registry.archiveSession).toHaveBeenCalledWith('s1', { stopActivity: true });
  });

  it('sessionController 经 ctx.get 提供时用它的活跃时间', async () => {
    const ctx = makeCtx({
      sessionQuery: { listSessions: async () => [{ header: { id: 'a', cwd: '/w', createdAt: 100 }, live: false }] },
      get: (name: string) =>
        name === 'sessionController'
          ? { list: async () => ({ items: [{ sessionId: 'a', updatedAt: 500, blank: true }] }) }
          : undefined,
    }) as unknown as Record<string, unknown>;
    Object.defineProperty(ctx, 'sessionController', {
      get() { throw new Error('cannot get property "sessionController" without inject'); },
      configurable: true,
    });

    const adapter = createHostAdapter(ctx as never);
    expect((await adapter.listSessions())[0]).toMatchObject({ updatedAt: 500, blank: true });
  });
});

describe('会话有没有工作树（sessionWorktree）', () => {
  it('从 observeSession 的 worktree 数组判断建树记录，并在读完后释放租约', async () => {
    const dispose = vi.fn();
    const observeSession = vi.fn(async () => ({
      projections: { values: { worktree: [{ worktree: { path: '/tmp/t', branch: 'b' } }] } },
      [Symbol.dispose]: dispose,
    }));
    const adapter = createHostAdapter(makeCtx({ sessionQuery: { observeSession } }));

    expect(await adapter.sessionWorktree('s1')).toBe(true);
    expect(observeSession).toHaveBeenCalledWith('s1', { projectionMode: 'all' });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('投影里没有建树记录 → false', async () => {
    const adapter = createHostAdapter(makeCtx({
      sessionQuery: { observeSession: async () => ({ projections: { values: { worktree: [] } } }) },
    }));

    expect(await adapter.sessionWorktree('s1')).toBe(false);
  });

  it('缺 observeSession、没有该投影或读失败都回 undefined（不抛）', async () => {
    const noObserve = createHostAdapter(makeCtx({ sessionQuery: {} }));
    expect(await noObserve.sessionWorktree('s1')).toBeUndefined();

    const noWorktree = createHostAdapter(makeCtx({
      sessionQuery: { observeSession: async () => ({ projections: { values: {} } }) },
    }));
    expect(await noWorktree.sessionWorktree('s1')).toBeUndefined();

    const failing = createHostAdapter(makeCtx({
      sessionQuery: { observeSession: async () => { throw new Error('EIO'); } },
    }));
    expect(await failing.sessionWorktree('s1')).toBeUndefined();
  });

  it('读投影抛错时仍释放租约', async () => {
    const dispose = vi.fn();
    const observation = {
      get projections(): never { throw new Error('EIO'); },
      [Symbol.dispose]: dispose,
    };
    const adapter = createHostAdapter(makeCtx({
      sessionQuery: { observeSession: async () => observation },
    }));

    expect(await adapter.sessionWorktree('s1')).toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('投影缺席、非数组或读取抛错时改读原始日志的 plugin:worktree/created 记录', async () => {
    const noWorktree = createHostAdapter(makeCtx({
      sessionQuery: {
        observeSession: async () => ({ projections: { values: {} } }),
        readSession: async () => ({ events: [{ type: 'message/append', data: {} }, createdWorktreeEvent()] }),
      },
    }));
    expect(await noWorktree.sessionWorktree('s1')).toBe(true);

    const nonArray = createHostAdapter(makeCtx({
      sessionQuery: {
        observeSession: async () => ({ projections: { values: { worktree: { created: [] } } } }),
        readSession: async () => ({ events: [createdWorktreeEvent()] }),
      },
    }));
    expect(await nonArray.sessionWorktree('s1')).toBe(true);

    const failing = createHostAdapter(makeCtx({
      sessionQuery: {
        observeSession: async () => { throw new Error('failed to project session'); },
        readSession: async () => ({ events: [createdWorktreeEvent()] }),
      },
    }));
    expect(await failing.sessionWorktree('s1')).toBe(true);
  });

  it('worktree 投影形状不符（非数组且非缺席）记 warn 并改读原始日志', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const adapter = createHostAdapter(makeCtx({
      sessionQuery: {
        observeSession: async () => ({ projections: { values: { worktree: 'yes' } } }),
        readSession: async () => ({ events: [createdWorktreeEvent()] }),
      },
    }), logger);

    expect(await adapter.sessionWorktree('s1')).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('worktree 投影形状不符');
  });

  it('worktree 投影缺席（缓存未命中/未注册）不记 warn，静默走权威日志', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const adapter = createHostAdapter(makeCtx({
      sessionQuery: {
        observeSession: async () => ({ projections: { values: {} } }),
        readSession: async () => ({ events: [] }),
      },
    }), logger);

    expect(await adapter.sessionWorktree('s1')).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('原始日志判定与宿主 fold 同口径：ignorable、记录类型、四字段非空且无多余键', async () => {
    const read = (events: unknown[]) => createHostAdapter(makeCtx({
      sessionQuery: { readSession: async () => ({ events }) },
    })).sessionWorktree('s1');
    const data = createdWorktreeEvent().data as Record<string, unknown>;
    const { repositoryRoot: _omitted, ...missingField } = data;

    expect(await read([])).toBe(false);
    expect(await read([{ type: 'message/append', data: {} }])).toBe(false);
    expect(await read([createdWorktreeEvent()])).toBe(true);
    expect(await read([createdWorktreeEvent({ ignorable: false })])).toBe(false);
    expect(await read([createdWorktreeEvent({ type: 'plugin:worktree/entered' })])).toBe(false);
    expect(await read([createdWorktreeEvent({ data: { ...data, branch: '' } })])).toBe(false);
    expect(await read([createdWorktreeEvent({ data: { ...data, branch: 7 } })])).toBe(false);
    expect(await read([createdWorktreeEvent({ data: missingField })])).toBe(false);
    expect(await read([createdWorktreeEvent({ data: { ...data, extra: 1 } })])).toBe(false);
    expect(await read([createdWorktreeEvent({ data: null })])).toBe(false);
  });

  it('原始日志也读不到（无 readSession、抛错、没有 events）仍回 undefined，不抛', async () => {
    expect(await createHostAdapter(makeCtx({ sessionQuery: {} })).sessionWorktree('s1')).toBeUndefined();
    expect(await createHostAdapter(makeCtx({
      sessionQuery: { readSession: async () => { throw new Error('corrupt'); } },
    })).sessionWorktree('s1')).toBeUndefined();
    expect(await createHostAdapter(makeCtx({
      sessionQuery: { readSession: async () => undefined },
    })).sessionWorktree('s1')).toBeUndefined();
  });
});

describe('排队消息改成插话（sessionController.updateQueue）', () => {
  it('没有 sessionController / updateQueue 时不可用', () => {
    expect(createHostAdapter(makeCtx()).queueMutation()).toBeUndefined();
    expect(createHostAdapter(makeCtx({
      sessionController: { list: async () => ({}) },
    })).queueMutation()).toBeUndefined();
  });

  it('有 updateQueue 时可用，并原样传会话、消息与 steer 动作', async () => {
    const updateQueue = vi.fn(async () => ({ accepted: true }));
    const adapter = createHostAdapter(makeCtx({ sessionController: { updateQueue } }));

    expect(adapter.queueMutation()).toBeDefined();
    expect(await adapter.queueMutation()!.steer('session-a', 'm-1')).toEqual({ ok: true });
    expect(updateQueue).toHaveBeenCalledWith({
      sessionId: 'session-a',
      itemId: 'm-1',
      action: { kind: 'steer' },
    });
  });

  it('宿主拒绝 accepted=false：按失败处理，不冒充成功', async () => {
    const adapter = createHostAdapter(makeCtx({
      sessionController: { updateQueue: async () => ({ accepted: false }) },
    }));

    expect(await adapter.queueMutation()!.steer('s', 'm')).toEqual({ ok: false, reason: 'failed' });
  });

  it('宿主错误码归一成 not-found / steer-unavailable，其它保留原因', async () => {
    const withCode = (code: string) => createHostAdapter(makeCtx({
      sessionController: {
        updateQueue: async () => { throw Object.assign(new Error('nope'), { code }); },
      },
    }));

    expect(await withCode('session/queue-item-not-found').queueMutation()!.steer('s', 'm'))
      .toEqual({ ok: false, reason: 'not-found' });
    expect(await withCode('session/steer-unavailable').queueMutation()!.steer('s', 'm'))
      .toEqual({ ok: false, reason: 'steer-unavailable' });
    expect(await withCode('EIO').queueMutation()!.steer('s', 'm'))
      .toMatchObject({ ok: false, reason: 'failed' });
  });

  it('删除原样传会话、消息与 remove 动作', async () => {
    const updateQueue = vi.fn(async () => ({ accepted: true }));
    const adapter = createHostAdapter(makeCtx({ sessionController: { updateQueue } }));

    expect(await adapter.queueMutation()!.remove('session-a', 'm-1')).toEqual({ ok: true });
    expect(updateQueue).toHaveBeenCalledWith({
      sessionId: 'session-a',
      itemId: 'm-1',
      action: { kind: 'remove' },
    });
  });

  it('删除只把 queue-item-not-found 归一成 not-found，其余按失败', async () => {
    const withCode = (code: string) => createHostAdapter(makeCtx({
      sessionController: {
        updateQueue: async () => { throw Object.assign(new Error('nope'), { code }); },
      },
    }));

    expect(await withCode('session/queue-item-not-found').queueMutation()!.remove('s', 'm'))
      .toEqual({ ok: false, reason: 'not-found' });
    expect(await withCode('session/steer-unavailable').queueMutation()!.remove('s', 'm'))
      .toMatchObject({ ok: false, reason: 'failed' });
  });
});

describe('读当前分支（headOf）', () => {
  function fakeSubprocess(reply: (argv: readonly string[]) => { code: number; text: string }) {
    const calls: Array<{ argv: readonly string[]; cwd: string; env?: Readonly<Record<string, string>> }> = [];
    const service = {
      resolveExecutable: async () => 'git',
      spawn(spec: {
        argv: readonly string[];
        cwd: string;
        env?: Readonly<Record<string, string>>;
      }) {
        calls.push({ argv: spec.argv, cwd: spec.cwd, env: spec.env });
        const { code, text } = reply(spec.argv);
        return {
          collected: { stdout: { readFrom: () => ({ text }) } },
          done: Promise.resolve({ exitCode: code }),
          terminate: () => {},
          waitForExit: async () => {},
        };
      },
    };
    return { service, calls };
  }

  it('读 HEAD 提交与分支，命令带 -C 目录与只读环境', async () => {
    const { service, calls } = fakeSubprocess((argv) =>
      (argv.includes('--verify') ? { code: 0, text: '6b1f02c0ffee\n' } : { code: 0, text: 'main\n' }));
    const adapter = createHostAdapter(makeCtx({ subprocess: service }));

    expect(await adapter.headOf('D:\\repo')).toEqual({ commit: '6b1f02c0ffee', branch: 'main' });
    expect(calls[0]?.argv).toEqual(['git', '-C', 'D:\\repo', 'rev-parse', '--verify', 'HEAD^{commit}']);
    expect(calls[0]?.env).toEqual({ GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });
  });

  it('detached HEAD：symbolic-ref 失败时只给提交', async () => {
    const { service } = fakeSubprocess((argv) =>
      (argv.includes('--verify') ? { code: 0, text: 'abc123\n' } : { code: 1, text: '' }));
    const adapter = createHostAdapter(makeCtx({ subprocess: service }));

    expect(await adapter.headOf('D:\\repo')).toEqual({ commit: 'abc123' });
  });

  it('不是仓库 / 没有 subprocess 服务 / 执行失败：一律 undefined，不抛', async () => {
    const notRepo = fakeSubprocess(() => ({ code: 128, text: '' }));
    expect(await createHostAdapter(makeCtx({ subprocess: notRepo.service })).headOf('D:\\x')).toBeUndefined();
    expect(await createHostAdapter(makeCtx()).headOf('D:\\x')).toBeUndefined();

    const broken = {
      resolveExecutable: async () => { throw new Error('spawn EPERM'); },
      spawn: () => { throw new Error('unreachable'); },
    };
    expect(await createHostAdapter(makeCtx({ subprocess: broken })).headOf('D:\\x')).toBeUndefined();
  });
});

describe('会话改名（sessionTitle）', () => {
  const session = { id: 'session-x' };
  const agents = { get: (id: string) => (id === 'session-x' ? { session } : undefined) };

  it('把用户标题交给宿主，并回报宿主规范化后的标题', () => {
    const sessionTitle = { rename: vi.fn(() => ({ title: '修登录' })) };
    const adapter = createHostAdapter(makeCtx({ sessionTitle, agents }));

    expect(adapter.renameSession('session-x', '  修登录  ')).toEqual({ ok: true, title: '修登录' });
    expect(sessionTitle.rename).toHaveBeenCalledWith(session, '  修登录  ');
  });

  it('标题被规范化成空 → invalid（按错误名识别，不依赖 instanceof）', () => {
    const error = new Error('title is empty');
    error.name = 'SessionTitleInvalidError';
    const adapter = createHostAdapter(makeCtx({
      sessionTitle: { rename: vi.fn(() => { throw error; }) },
      agents,
    }));

    const outcome = adapter.renameSession('session-x', '   ');
    expect(outcome.ok === false && outcome.reason).toBe('invalid');
  });

  it('会话已关闭 → not-live', () => {
    const adapter = createHostAdapter(makeCtx({
      sessionTitle: { rename: vi.fn(() => { throw new Error('session is not live'); }) },
      agents,
    }));

    const outcome = adapter.renameSession('session-x', '新名字');
    expect(outcome.ok === false && outcome.reason).toBe('not-live');
  });

  it('会话不在线 → not-live', () => {
    const adapter = createHostAdapter(makeCtx({
      sessionTitle: { rename: vi.fn() },
      agents: { get: () => undefined },
    }));

    expect(adapter.renameSession('session-x', '新名字')).toEqual({ ok: false, reason: 'not-live' });
  });

  it('其它错误 → failed，并保留原始文案', () => {
    const adapter = createHostAdapter(makeCtx({
      sessionTitle: { rename: vi.fn(() => { throw new Error('EIO'); }) },
      agents,
    }));

    const outcome = adapter.renameSession('session-x', '新名字');
    expect(outcome.ok === false && outcome.reason).toBe('failed');
    expect(outcome.ok === false && outcome.message).toContain('EIO');
  });
});

describe('workspaceList', () => {
  function makeLogger() {
    return { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  }

  it('从默认环境解析主目录，标题为空时回退目录名', () => {
    const mainDirectory = vi.fn((id: string) => (id === 'env-a' ? '/real/proj' : '/real/other'));
    const registry = {
      list: vi.fn(() => [
        { id: 'w-a', defaultEnvironmentId: 'env-a', title: '项目', sessionIds: ['s1'] },
        { id: 'w-b', defaultEnvironmentId: 'env-b', title: '  ' },
      ]),
      environments: { mainDirectory },
    };
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }));

    expect(adapter.workspaceList()).toEqual([
      { id: 'w-a', title: '项目', path: '/real/proj', sessionIds: ['s1'] },
      { id: 'w-b', title: 'other', path: '/real/other', sessionIds: [] },
    ]);
    expect(mainDirectory).toHaveBeenCalledWith('env-a');
    expect(mainDirectory).toHaveBeenCalledWith('env-b');
  });

  it('主目录解析失败的工作区跳过并 warn，其余照常返回', () => {
    const logger = makeLogger();
    const registry = {
      list: vi.fn(() => [
        { id: 'w-bad', defaultEnvironmentId: 'env-bad' },
        { id: 'w-ok', defaultEnvironmentId: 'env-ok', title: '正常' },
      ]),
      environments: {
        mainDirectory: vi.fn((id: string) => {
          if (id === 'env-bad') throw new Error('unknown environment');
          return '/real/ok';
        }),
      },
    };
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }), logger);

    expect(adapter.workspaceList()).toEqual([{ id: 'w-ok', title: '正常', path: '/real/ok', sessionIds: [] }]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('形状不对的工作区记录直接跳过', () => {
    const registry = {
      list: vi.fn(() => [{}, { id: 'w-empty', defaultEnvironmentId: '' }, null]),
      environments: { mainDirectory: vi.fn(() => '/real/proj') },
    };
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }));

    expect(adapter.workspaceList()).toEqual([]);
    expect(registry.environments.mainDirectory).not.toHaveBeenCalled();
  });

  it('服务缺少 environments.mainDirectory 时按缺失处理', () => {
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: { list: () => [] } }));

    expect(adapter.workspaceRegistry()).toBeUndefined();
    expect(adapter.workspaceList()).toEqual([]);
  });

  it('list() 抛错时返回空数组并 warn', () => {
    const logger = makeLogger();
    const registry = {
      list: vi.fn(() => { throw new Error('EIO'); }),
      environments: { mainDirectory: vi.fn(() => '/real/proj') },
    };
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }), logger);

    expect(adapter.workspaceList()).toEqual([]);
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('attachSessionToWorkspace', () => {
  function makeLogger() {
    return { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  }

  function makeRegistry(over: Record<string, unknown> = {}) {
    return {
      create: vi.fn().mockResolvedValue({
        id: 'w-proj',
        defaultEnvironmentId: 'env-proj',
        title: 'proj',
        attachSession: vi.fn().mockResolvedValue(undefined),
      }),
      resolveBySession: vi.fn(() => undefined),
      list: vi.fn(() => []),
      environments: { mainDirectory: vi.fn(() => '/proj') },
      ...over,
    };
  }

  it('把会话挂载到 cwd 对应的工作区（标题交给宿主按目录名生成）', async () => {
    const ws = {
      id: 'w-proj',
      defaultEnvironmentId: 'env-proj',
      title: 'proj',
      attachSession: vi.fn().mockResolvedValue(undefined),
    };
    const registry = makeRegistry({ create: vi.fn().mockResolvedValue(ws) });
    const logger = makeLogger();
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }), logger);

    await adapter.attachSessionToWorkspace('sess-1', '/proj');

    // 不再传自定义标题：宿主的自动标题 = 目录名
    expect(registry.resolveBySession).toHaveBeenCalledWith('sess-1');
    expect(registry.create).toHaveBeenCalledWith('/proj');
    expect(ws.attachSession).toHaveBeenCalledWith('sess-1');
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith('host adapter: attached session sess-1 to workspace w-proj');
  });

  it('会话已归属工作区时跳过，不再 create/attach', async () => {
    const ws = { id: 'w-old', defaultEnvironmentId: 'env-old', attachSession: vi.fn() };
    const registry = makeRegistry({ resolveBySession: vi.fn(() => ws) });
    const logger = makeLogger();
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }), logger);

    await adapter.attachSessionToWorkspace('sess-1', '/proj');

    expect(registry.resolveBySession).toHaveBeenCalledWith('sess-1');
    expect(registry.create).not.toHaveBeenCalled();
    expect(ws.attachSession).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('registry 无 create() 时 warn 并跳过', async () => {
    const logger = makeLogger();
    const registry = makeRegistry({ create: undefined });
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }), logger);

    await expect(adapter.attachSessionToWorkspace('sess-1', '/proj')).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('create() 失败时吞掉异常并 warn', async () => {
    const logger = makeLogger();
    const registry = makeRegistry({ create: vi.fn().mockRejectedValue(new Error('not a directory')) });
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }), logger);

    await expect(adapter.attachSessionToWorkspace('sess-1', '/proj')).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('attachSession() 失败时吞掉异常并 warn', async () => {
    const logger = makeLogger();
    const ws = {
      id: 'w-proj',
      defaultEnvironmentId: 'env-proj',
      attachSession: vi.fn().mockRejectedValue(new Error('session owned')),
    };
    const registry = makeRegistry({ create: vi.fn().mockResolvedValue(ws) });
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }), logger);

    await expect(adapter.attachSessionToWorkspace('sess-1', '/proj')).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('create() 返回不含 attachSession 的对象时 warn（接口演进防护）', async () => {
    const logger = makeLogger();
    const registry = makeRegistry({
      create: vi.fn().mockResolvedValue({ id: 'w-proj', defaultEnvironmentId: 'env-proj' }),
    });
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }), logger);

    await expect(adapter.attachSessionToWorkspace('sess-1', '/proj')).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('workingDirectory（已写进 inject）', () => {
  /** ctx 的最小形态：只挂 adapter 会读的服务，其余保持 undefined */
  function ctxWith(working: unknown) {
    return makeCtx({
      workingDirectory: working,
      agents: { get: () => ({ session: { header: { id: 's1', cwd: 'D:\\header' } } }) },
    });
  }

  it('defaultWorkspacePath 取 workingDirectory.defaultDirectory，不看工作区标题', () => {
    const list = vi.fn(() => [{
      id: 'w1',
      title: 'default-workspace',
      path: 'D:\\Documents\\default-workspace',
      sessionIds: [],
      attachSession: async () => {},
    }]);
    const adapter = createHostAdapter(makeCtx({
      workingDirectory: { defaultDirectory: 'D:\\ws' },
      workspaceRegistry: { list },
    }));
    expect(adapter.defaultWorkspacePath()).toBe('D:\\ws');
    expect(list).not.toHaveBeenCalled();
  });

  it('sessionDirectory 优先用 workingDirectory.get(session)', () => {
    const adapter = createHostAdapter(ctxWith({ get: () => 'D:\\live' }));
    expect(adapter.sessionDirectory('s1')).toBe('D:\\live');
  });

  it('会话目录取不到时退回 header.cwd', () => {
    const adapter = createHostAdapter(ctxWith({ get: () => undefined }));
    expect(adapter.sessionDirectory('s1')).toBe('D:\\header');
    expect(adapter.defaultWorkspacePath()).toBeUndefined();
  });
});

describe('jobs（可选服务）', () => {
  it('只数该会话名下仍在跑的任务', () => {
    const adapter = createHostAdapter(makeCtx({
      jobs: {
        list: () => [
          { owner: 's1', status: 'running' },
          { owner: 's1', status: 'stopping' },
          { owner: 's1', status: 'completed' },
          { owner: 's2', status: 'running' },
          { status: 'running' },
        ],
      },
    }));
    expect(adapter.liveJobCount('s1')).toBe(2);
  });

  it('按会话现查 list，服务缺失或读失败按 0', () => {
    const list = vi.fn(() => [{ owner: 's1', status: 'running' }]);
    expect(createHostAdapter(makeCtx({ jobs: { list } })).liveJobCount('s1')).toBe(1);
    expect(list).toHaveBeenCalledWith('s1');

    expect(createHostAdapter(makeCtx()).liveJobCount('s1')).toBe(0);
    const failing = createHostAdapter(makeCtx({ jobs: { list: () => { throw new Error('boom'); } } }));
    expect(failing.liveJobCount('s1')).toBe(0);
  });

  it('服务在时列进 capabilities', () => {
    expect(createHostAdapter(makeCtx({ jobs: { list: () => [] } })).capabilities).toContain('jobs');
    expect(createHostAdapter(makeCtx()).capabilities).not.toContain('jobs');
  });

  it('killLiveJobs：只 kill 该会话名下的在跑任务，并以会话为 caller', () => {
    const kill = vi.fn(() => 'requested' as const);
    const adapter = createHostAdapter(makeCtx({
      jobs: {
        list: () => [
          { id: 'job-a', owner: 's1', status: 'running' },
          { id: 'job-b', owner: 's1', status: 'stopping' },
          { id: 'job-c', owner: 's1', status: 'completed' },
          { id: 'job-d', owner: 's2', status: 'running' },
          { id: 'job-e', status: 'running' },
        ],
        kill,
      },
    }));

    expect(adapter.killLiveJobs('s1')).toBe(2);
    expect(kill.mock.calls).toEqual([
      ['job-a', 's1', '用户执行 /stop'],
      ['job-b', 's1', '用户执行 /stop'],
    ]);
  });

  it('killLiveJobs：已结束的任务不计入停止数', () => {
    const adapter = createHostAdapter(makeCtx({
      jobs: {
        list: () => [
          { id: 'job-a', owner: 's1', status: 'running' },
          { id: 'job-b', owner: 's1', status: 'running' },
        ],
        kill: (id: string) => (id === 'job-a' ? 'requested' : 'already-finished'),
      },
    }));

    expect(adapter.killLiveJobs('s1')).toBe(1);
  });

  it('killLiveJobs：服务缺失、读取或 kill 失败按 0', () => {
    expect(createHostAdapter(makeCtx()).killLiveJobs('s1')).toBe(0);

    const failingList = createHostAdapter(makeCtx({
      jobs: { list: () => { throw new Error('boom'); }, kill: vi.fn() },
    }));
    expect(failingList.killLiveJobs('s1')).toBe(0);

    const failingKill = createHostAdapter(makeCtx({
      jobs: {
        list: () => [{ id: 'job-a', owner: 's1', status: 'running' }],
        kill: () => { throw new Error('EACCES'); },
      },
    }));
    expect(failingKill.killLiveJobs('s1')).toBe(0);
  });

  describe('宿主服务读取（HostPort）', () => {
    it('onAgentDisposed / onSessionArchived 统一带 global，并把事件负载原样交给监听器', () => {
      const on = vi.fn();
      const adapter = createHostAdapter(makeCtx({ on }));
      const handler = vi.fn();

      adapter.onAgentDisposed(handler);
      adapter.onSessionArchived(handler);
      expect(on.mock.calls[0]?.[0]).toBe('agent/disposed');
      expect(on.mock.calls[0]?.[2]).toEqual({ global: true });

      on.mock.calls[0]?.[1]({ agent: { id: 's1' } });
      expect(handler).toHaveBeenCalledWith('s1');

      handler.mockClear();
      expect(on.mock.calls[1]?.[0]).toBe('workspace/session-archived');
      expect(on.mock.calls[1]?.[2]).toEqual({ global: true });
      on.mock.calls[1]?.[1]({ sessionId: 's2' });
      expect(handler).toHaveBeenCalledWith('s2');
    });

    it('agentPresets 走 ctx.get 软读：缺失为 undefined，注册后现读生效', () => {
      const services: Record<string, unknown> = {};
      const adapter = createHostAdapter({
        get: (name: string) => services[name],
      } as never);

      expect(adapter.agentPresets()).toBeUndefined();

      const presets = { defaultId: 'coder' };
      services.agentPresets = presets;

      expect(adapter.agentPresets()).toBe(presets);
    });

    it('sessionReferenceResolver 缺失即不支持；注册后原样给出候选，不判断引用语法', async () => {
      const agent = { id: 'agent-a' };
      const services: Record<string, unknown> = { agents: { get: () => agent } };
      const adapter = createHostAdapter(makeCtx(services));
      const SID = 'session-abcdef12-3456-7890-abcd-ef1234567890';
      const MENTION = '@[目标](dsh-session:eyJpZCI6IngifQ)';

      expect(adapter.sessionReferences()).toBeUndefined();

      services.sessionReferenceResolver = {};
      expect(adapter.sessionReferences()).toBeUndefined();

      const remoteExportCandidates = vi.fn(async () => [
        { sessionId: SID, mention: MENTION },
        { sessionId: 'session-99999999-3456-7890-abcd-ef1234567890', mention: '@[别的](dsh-session:eyJpZCI6IngifQ)' },
      ]);
      services.sessionReferenceResolver = { remoteExportCandidates };

      const refs = adapter.sessionReferences();
      expect(refs).toBeDefined();
      expect(await refs!.candidates(SID)).toEqual([
        { sessionId: SID, mention: MENTION },
        { sessionId: 'session-99999999-3456-7890-abcd-ef1234567890', mention: '@[别的](dsh-session:eyJpZCI6IngifQ)' },
      ]);
      expect(remoteExportCandidates).toHaveBeenCalledWith(agent, '', expect.any(AbortSignal));
    });

    it('会话不在线时不问宿主服务；候选读取失败返回空数组并记日志', async () => {
      const remoteExportCandidates = vi.fn(async () => { throw new Error('boom'); });
      const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
      const services: Record<string, unknown> = {
        sessionReferenceResolver: { remoteExportCandidates },
        agents: { get: () => undefined },
      };
      const adapter = createHostAdapter(makeCtx({
        get: (name: string) => services[name],
      }), logger);
      const refs = adapter.sessionReferences()!;

      expect(await refs.candidates('session-abcdef12-3456-7890-abcd-ef1234567890')).toEqual([]);
      expect(remoteExportCandidates).not.toHaveBeenCalled();

      services.agents = { get: () => ({ id: 'agent-a' }) };
      expect(await refs.candidates('session-abcdef12-3456-7890-abcd-ef1234567890')).toEqual([]);
      expect(logger.warn).toHaveBeenCalled();
    });

    it('settings / permissionPresets / commands / sessionProjections / 模型端口每次现读', async () => {
      const session = { header: { id: 's1' } };
      const agent = { id: 's1', session };
      const services: Record<string, unknown> = { agents: { get: () => agent } };
      const adapter = createHostAdapter(makeCtx(services));

      const settings = { update: async () => undefined, describe: () => [] };
      services.settings = settings;
      expect(adapter.settings()).toBe(settings);

      const permissionPresets = { names: [], defaultPreset: 'strict', current: vi.fn(() => 'strict'), set: vi.fn() };
      services.permissionPresets = permissionPresets;
      expect(adapter.permissionPresets().names).toEqual([]);
      expect(adapter.permissionPresets().current('s1')).toBe('strict');
      expect(permissionPresets.current).toHaveBeenCalledWith(session);

      const commands = { find: vi.fn(() => undefined), execute: vi.fn(async () => undefined) };
      services.commands = commands;
      adapter.commands().find('s1', 'status');
      expect(commands.find).toHaveBeenCalledWith(agent, 'status');
      await adapter.commands().execute('s1', '/status', [], new AbortController().signal);
      expect(commands.execute).toHaveBeenCalledWith(agent, '/status', [], expect.any(AbortSignal));

      const sessionProjections = { getProjections: vi.fn(() => ({ values: { worktree: [] } })) };
      services.sessionProjections = sessionProjections;
      expect(adapter.sessionProjections().projection('s1', 'worktree')).toEqual({ created: [] });
      expect(sessionProjections.getProjections).toHaveBeenCalledWith(session, ['worktree']);

      const agentDefaultModel = {
        currentSelection: () => ({ provider: 'p', model: 'm' }),
        saveSelection: vi.fn(async () => undefined),
      };
      services.agentDefaultModel = agentDefaultModel;
      expect(adapter.defaultSelection()).toEqual({ provider: 'p', model: 'm' });
      expect(adapter.resolveDefault()).toEqual({ provider: 'p', model: 'm' });
      await adapter.saveDefaultSelection({ provider: 'x', model: 'y' });
      expect(agentDefaultModel.saveSelection).toHaveBeenCalledWith({ provider: 'x', model: 'y' });

      const llm = {
        listProviders: () => [{ id: 'p', name: 'P' }],
        listModels: async () => [{ id: 'm', name: 'M' }],
      };
      services.llm = llm;
      expect(adapter.listProviders()).toEqual(['p']);
      expect(await adapter.listModels()).toEqual([{ provider: 'p', id: 'm', name: 'M' }]);
      expect(await adapter.hasModel('p', 'm')).toBe(true);
    });

    it('模型端口：缺失或无效选择时回落插件默认，写默认值只走宿主服务', async () => {
      const fallback = { provider: 'deepseek-official', model: 'deepseek-v4-flash' };

      const absent = createHostAdapter(makeCtx());
      expect(absent.defaultSelection()).toEqual(fallback);
      expect(absent.resolveDefault()).toEqual(fallback);
      expect(() => absent.listProviders()).toThrow(/unavailable/);
      await expect(absent.saveDefaultSelection({ provider: 'x', model: 'y' }))
        .rejects.toThrow(/unavailable/);

      const invalid = createHostAdapter(makeCtx({
        agentDefaultModel: { currentSelection: () => ({}), saveSelection: async () => undefined },
      }));
      expect(invalid.defaultSelection()).toEqual(fallback);

      const service = {
        currentSelection: () => ({ provider: 'p', model: 'm' }),
        saveSelection: vi.fn(async () => undefined),
      };
      const present = createHostAdapter(makeCtx({ agentDefaultModel: service }));
      expect(present.defaultSelection()).toEqual({ provider: 'p', model: 'm' });
      expect(present.resolveDefault()).toEqual({ provider: 'p', model: 'm' });
    });
  });
});

describe('请求与事件边界（HostPort 适配）', () => {
  interface Listener {
    handler: (...args: unknown[]) => unknown;
    options?: { global?: boolean; prepend?: boolean };
  }

  function ctxWithEvents(services: Record<string, unknown> = {}) {
    const listeners = new Map<string, Listener>();
    const on = vi.fn((event: string, handler: (...args: unknown[]) => unknown, options?: Listener['options']) => {
      listeners.set(event, { handler, options });
      return () => true;
    });
    return { ctx: makeCtx({ ...services, on }), listeners };
  }

  it('onRequests：两个瀑布事件都以 global+prepend 注册，归一后交给功能处理器', async () => {
    const { ctx, listeners } = ctxWithEvents();
    const adapter = createHostAdapter(ctx);
    const seen: unknown[] = [];

    const handlers: Parameters<typeof adapter.onRequests>[0] = {
      question: async (request, next) => {
        seen.push(request);
        return request.sessionId === 'sess-web' ? next() : { answers: [] };
      },
      approval: async (request, next) => {
        seen.push(request);
        return request.sessionId === 'sess-web' ? next() : 'unavailable';
      },
    };
    adapter.onRequests(handlers);

    const question = listeners.get('user-questions/request');
    const approval = listeners.get('approval/request');
    expect(question?.options).toEqual({ global: true, prepend: true });
    expect(approval?.options).toEqual({ global: true, prepend: true });

    const nextQuestion = vi.fn(async () => ({ answers: [{ id: 'q', selected: ['web'] }] }));
    await question!.handler(
      { questions: [{ id: 'q', question: '选哪个？' }], agent: { id: 'sess-qq' } },
      nextQuestion,
    );
    expect(seen[0]).toEqual({
      questions: [{ id: 'q', question: '选哪个？' }],
      sessionId: 'sess-qq',
    });
    expect(nextQuestion).not.toHaveBeenCalled();

    await question!.handler({ questions: [], agent: { id: 'sess-web' } }, nextQuestion);
    expect(nextQuestion).toHaveBeenCalledTimes(1);

    const events = [{ type: 'tool/call', data: { callId: 'c1', arguments: JSON.stringify({ command: 'ls -la' }) } }];
    const nextApproval = vi.fn(async () => 'allowed-once');
    await approval!.handler(
      {
        agent: { id: 'sess-qq', session: { readEvents: async () => events } },
        toolName: 'bash',
        callId: 'c1',
        reason: '列目录',
      },
      nextApproval,
    );
    expect(seen[2]).toEqual({
      sessionId: 'sess-qq',
      toolName: 'bash',
      callId: 'c1',
      command: 'ls -la',
      reason: '列目录',
    });
    expect(nextApproval).not.toHaveBeenCalled();

    await approval!.handler({ agent: { id: 'sess-web' }, toolName: 'bash' }, nextApproval);
    expect(nextApproval).toHaveBeenCalledTimes(1);
  });

  it('onSessionEvent：进入功能回调前读成图片字节，读不到不影响事件', async () => {
    const attachments = {
      readImage: vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]) })),
    };
    const { ctx, listeners } = ctxWithEvents({ attachments });
    const adapter = createHostAdapter(ctx);
    const seen: Array<{ sessionId: string; event: unknown }> = [];
    adapter.onSessionEvent((sessionId, event) => {
      seen.push({ sessionId, event });
    });
    expect(listeners.get('session/event')?.options).toEqual({ global: true });

    listeners.get('session/event')!.handler({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [
        { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png' } },
      ] } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seen).toHaveLength(1);
    expect(seen[0]!.sessionId).toBe('sess-qq');
    const event = seen[0]!.event as { data: { message: { content: Array<{ image?: { mediaType: string; bytes: Uint8Array } }> } } };
    const block = event.data.message.content[0];
    expect(block?.image?.mediaType).toBe('image/png');
    expect(Array.from(block?.image?.bytes ?? [])).toEqual([1, 2, 3]);
  });

  it('sessionLog：持久化日志里的 assistant/message 图片也归一成字节', async () => {
    const attachments = {
      readImage: vi.fn(async () => ({ data: new Uint8Array([4, 5]) })),
    };
    const adapter = createHostAdapter(makeCtx({
      attachments,
      sessionQuery: {
        readSession: async () => ({
          events: [{
            seq: 1,
            type: 'assistant/message',
            data: { message: { content: [
              { type: 'image', attachment: { attachmentId: 'a2', mediaType: 'image/jpeg' } },
            ] } },
          }],
        }),
      },
    }));

    const events = await adapter.sessionLog('s1');
    const event = events?.[0] as { data: { message: { content: Array<{ image?: { mediaType: string; bytes: Uint8Array } }> } } } | undefined;
    const block = event?.data.message.content[0];
    expect(block?.image?.mediaType).toBe('image/jpeg');
    expect(Array.from(block?.image?.bytes ?? [])).toEqual([4, 5]);
  });
});
