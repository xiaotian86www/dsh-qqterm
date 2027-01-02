/**
 * SessionManager.getOrCreate 会话 id 恢复/铸造路径的回归用例
 *
 * - E1：resume 失败只在确认「会话不存在」时才首次创建，其余故障 warn 后向上抛
 * - E2：resume 期间 /new 并发改写映射时不丢新 id；同 key 并发 getOrCreate 合并为一次
 * - E3 连带：prefs 损坏导致映射丢失时必须留下可见日志
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { compactCommand } from '../../../src/features/commands/session.ts';
import type { CommandDeps } from '../../../src/features/commands/types.ts';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { Logger } from '../../../src/types.ts';
import type { RawSessionEvent } from '../../../src/host/session-events.ts';
import { WorktreeError, worktreeErrorText } from '../../../src/features/session/worktree.ts';

const env = vi.hoisted(() => ({ home: '' }));

const { SessionManager } = await import('../../../src/features/session/session-manager.ts');
const { createHostAdapter } = await import('../../../src/host/adapter.ts');
const { SessionPrefsStore } = await import('../../../src/persistence/session-prefs-store.ts');
const prefsStore = () => new SessionPrefsStore({ path: `${env.home}/model-prefs.json` });

const APP_ID = 'app1';
const PEER = 'user1';
/** 聊天会话只有一个：固定 key */
const KEY = `qqterm:${APP_ID}:chat`;
const MINTED = /^s:[0-9a-f]{8}$/;
const shortSessionId = (id: string): string => `s:${id.replace(/^session-/, '').slice(0, 8).toLowerCase()}`;

/** 宿主原始 agent 的测试替身形状 */
interface DshAgent {
  id: string;
  ctx: Context;
  status: 'idle' | 'running';
  session: { id: string; header?: { cwd?: string; agentPreset?: string } };
  cancel: ReturnType<typeof vi.fn>;
  followup: ReturnType<typeof vi.fn>;
  steer?: ReturnType<typeof vi.fn>;
  whenIdle: ReturnType<typeof vi.fn>;
  model: { select(selection: AgentSelection): void };
}
interface DshAgentHandle { agent: DshAgent; dispose: ReturnType<typeof vi.fn> }
interface DshAgentRegistry {
  get(sessionId: string): DshAgent | undefined;
  list(): readonly DshAgent[];
  resume(options: { resumeSessionId: string }): Promise<DshAgentHandle>;
  create(options: { sessionId: string; meta?: { cwd?: string }; agentPreset?: string }): Promise<DshAgentHandle>;
}

type AgentSelection = { provider: string; model: string; reasoningEffort?: string };
/** 宿主 agent.model.select 的落点：sessionId → 最近一次选择 */
const agentSelections = new Map<string, AgentSelection>();
/** 测试挂的监听：模拟 model/selection 投影，断言写入顺序 */
let onAgentSelect: ((sessionId: string, selection: AgentSelection) => void) | undefined;

/** agents.resume 对不存在会话的报错 */
const notFound = (id: string): Error =>
  Object.assign(new Error(`session "${id}" not found`), { name: 'SessionPersistenceNotFoundError' });
/** 非「不存在」类失败：日志损坏 / 后端 IO / 同 id 未释放等 */
const corrupt = (id: string): Error => new Error(`EIO: corrupt session log for "${id}"`);

/**
 * 宿主 persistence 替身。
 *
 * 签名对齐宿主 `SessionPersistence.stat`：会话不存在返回 `undefined`（不抛），
 * 存在则返回快照。替身必须跟真实契约一致，不能带宿主没有的 `load()`：
 * 用例全绿也会在线上 TypeError。
 */
/** inject 保证存在的宿主服务：测试底座一并提供 */
function hostCtxServices() {
  // 宿主把模型选择记进会话（model/selection projection）：agent.model.select 的
  // 替身写 agentSelections，视图与 /model 断言都读这一份。
  const services = {
    llm: {
      listProviders: () => [{ id: 'p', name: 'p' }],
      listModels: async () => [],
      resolveModelInfo: async () => ({}),
    },
    sessionProjections: {
      getProjections: (session: { id?: string } | undefined) => {
        const selected = session?.id === undefined ? undefined : agentSelections.get(session.id);
        return { values: selected === undefined ? {} : { modelSelection: { lastUsed: selected, next: selected } } };
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'p', model: 'm' }),
      saveSelection: async () => {},
    },
    sessionPersistence: { stat: async () => undefined },
    sessionQuery: { listSessions: async () => [], readTitleSnapshots: async () => [] },
    sessionTitle: { rename: () => ({}) },
    workspaceRegistry: {
      list: () => [],
      environments: { mainDirectory: () => '/' },
      resolveBySession: () => undefined,
      create: async () => ({ id: 'w-root', defaultEnvironmentId: 'env-root', attachSession: async () => {} }),
    },
    agentPresets: { serviceFor: () => undefined },
    commands: { find: () => undefined, execute: async () => undefined },
    permissionPresets: { names: [], optionOf: () => undefined },
  };
  // 测试替身补上 ctx.get：插件读可选服务只走这个入口
  const get = (name: string) => (services as Record<string, unknown>)[name];
  Object.defineProperty(get, 'defaultServicesGet', { value: true });
  return { ...services, get };
}

function persistenceCtx(stat: (id: string) => Promise<{ header?: { agentPreset?: string } } | undefined>): Context {
  return {
    ...hostCtxServices(),
    sessionPersistence: { stat },
    get: (name: string) => (name === 'sessionPersistence' ? { stat } : undefined),
    on: vi.fn(),
  } as unknown as Context;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeAgent(id: string): DshAgent {
  return {
    id,
    ctx: {} as Context,
    status: 'idle',
    session: { id, readEvents: async () => [] },
    cancel: vi.fn(),
    followup: vi.fn(),
    steer: vi.fn(),
    whenIdle: vi.fn(async () => {}),
    // 宿主 dsh-agent 的 agent.model.select：append model/selection 事件
    model: {
      select: (selection: AgentSelection) => {
        agentSelections.set(id, { ...selection });
        onAgentSelect?.(id, selection);
      },
    },
  } as unknown as DshAgent;
}

function fakeHandle(id: string): DshAgentHandle {
  return { agent: fakeAgent(id), dispose: vi.fn(async () => {}) };
}

type ResumeImpl = (options: { resumeSessionId: string }) => Promise<DshAgentHandle>;

function createRegistry(resumeImpl: ResumeImpl) {
  const handles: DshAgentHandle[] = [];
  const allHandles: DshAgentHandle[] = [];
  const live = new Map<string, DshAgent>();
  const registry = {
    get: vi.fn((id: string) => live.get(id)),
    list: vi.fn(() => [...new Set(live.values())]),
    resume: vi.fn(async (options: { resumeSessionId: string }) => {
      const handle = await resumeImpl(options);
      allHandles.push(handle);
      // 宿主按 sessionId 取 live agent；测试替身可能返回固定 id，两个键都登记
      live.set(handle.agent.id, handle.agent);
      live.set(options.resumeSessionId, handle.agent);
      return handle;
    }),
    create: vi.fn(async (options: { sessionId: string; meta?: { cwd?: string } }) => {
      const handle = fakeHandle(options.sessionId);
      const cwd = options.meta?.cwd;
      if (cwd !== undefined) {
        // 真实宿主把建会话目录写进 session.header.cwd：工作区挂载与 /status 都按它算
        (handle.agent.session as { header?: { cwd?: string } }).header = { cwd };
      }
      handles.push(handle);
      allHandles.push(handle);
      live.set(options.sessionId, handle.agent);
      return handle;
    }),
  };
  return { registry, handles, allHandles };
}

function createLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
}

/** 所有日志调用参数拼接（断言某错误是否被记录） */
function allLogText(logger: Logger): string {
  return (['info', 'warn', 'error', 'debug'] as const)
    .flatMap((level) => vi.mocked(logger[level]).mock.calls.flat())
    .map(String)
    .join('\n');
}

const managers: Array<InstanceType<typeof SessionManager>> = [];

/** 无任何宿主服务的 ctx（无 sessionPersistence，存在性无法求证） */
function emptyCtx(): Context {
  return { ...hostCtxServices(), get: () => undefined, on: vi.fn() } as unknown as Context;
}

/** 默认替身：磁盘上没有任何会话（stat 一律 undefined） */
function absentCtx(): Context {
  return persistenceCtx(async () => undefined);
}

/** 替身：指定 id 的会话在盘上 */
function onDiskCtx(...ids: string[]): Context {
  const base = persistenceCtx(async (id) => (ids.includes(id) ? { header: {} } : undefined));
  return {
    ...base,
    sessionQuery: {
      ...(base as unknown as { sessionQuery: object }).sessionQuery,
      listSessions: async () => ids.map((id) => ({ header: { id } })),
    },
  } as unknown as Context;
}


/**
 * 替身：可归档的 workspaceRegistry，并记录 ctx.on 注册的监听器。
 *
 * 归档动作按宿主顺序派发 `workspace/session-archived`——监听器因此会先于
 * `archiveSession()` 的返回执行，正是线上发生的时序。
 */
function archiveCtx(options: { archived?: string[] } = {}) {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const registrations: Array<{ event: string; options?: { global?: boolean } }> = [];
  const archived = new Set(options.archived ?? []);
  const registry = {
    list: () => [],
    environments: { mainDirectory: () => '/' },
    resolveBySession: () => undefined,
    create: async () => ({ id: 'w-root', defaultEnvironmentId: 'env-root', attachSession: async () => {} }),
    archivedSessionIds: archived,
    pinnedSessionIds: new Set<string>(),
    archiveSession: vi.fn(async (id: string) => {
      archived.add(id);
      handlers.get('workspace/session-archived')?.({ sessionId: id });
    }),
    unarchiveSession: vi.fn(async (id: string) => { archived.delete(id); }),
  };
  const base = persistenceCtx(async () => ({ header: {} }));
  const ctx = {
    ...base,
    get: (name: string) => (
      name === 'workspaceRegistry'
        ? registry
        : (base as unknown as { get(service: string): unknown }).get(name)
    ),
    on: (event: string, handler: (...args: unknown[]) => void, opts?: { global?: boolean }) => {
      handlers.set(event, handler);
      registrations.push({ event, options: opts });
    },
  } as unknown as Context;
  return { ctx, registry, handlers, registrations, archived };
}

function createManagerWithCtx(
  registry: Pick<DshAgentRegistry, 'get' | 'resume' | 'create'>,
  ctx: Context,
  logger: Logger = createLogger(),
) {
  const config = ConfigSchema({
    appId: APP_ID,
    appSecret: 'secret',
    provider: 'p',
    model: 'm',
  } as QQTermConfig);
  // 宿主适配器按 sessionId 从 agents 服务取 live agent；测试的 registry 就是这份服务
  // 用原型而不是 spread：模块测试会在 ctx 上定义「属性访问即抛」的 getter 验证软读
  const hostCtx = Object.create(ctx) as Context & Record<string, unknown>;
  Object.defineProperty(hostCtx, 'agents', { value: registry, configurable: true, enumerable: true });
  const existingController = (ctx as unknown as { get?(name: string): unknown }).get?.('sessionController') as Record<string, unknown> | undefined;
  const sessionController = {
    ...existingController,
    resolveAgent: existingController?.resolveAgent ?? (async (id: string) => {
      const live = registry.get(id);
      if (live !== undefined) return { agent: live };
      try {
        const handle = await registry.resume({ resumeSessionId: id });
        return { agent: handle.agent };
      } catch (err) {
        const raw = err as { name?: unknown; code?: unknown; message?: unknown } | null;
        const message = typeof raw?.message === 'string' ? raw.message : String(err);
        const notFound = raw?.name === 'SessionPersistenceNotFoundError' || raw?.code === 'session/not-found';
        const locked = raw?.code === 'session/agent-busy' || raw?.code === 'session/writer-held';
        return { error: { code: notFound ? 'session/not-found' : locked ? 'session/agent-busy' : 'failed', message } };
      }
    }),
    create: existingController?.create ?? (async (request: { sessionId?: string; cwd?: string; agentPreset?: string }) => {
      const handle = await registry.create({
        sessionId: request.sessionId ?? '',
        meta: { ...(request.cwd === undefined ? {} : { cwd: request.cwd }) },
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
      });
      return { sessionId: handle.agent.id, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) };
    }),
    cancel: existingController?.cancel ?? (async (request: { sessionId: string }) => {
      registry.get(request.sessionId)?.cancel({ kind: 'user' });
    }),
  };
  hostCtx.get = (name: string) => {
    if (name === 'agents') return registry;
    if (name === 'sessionController') return sessionController;
    const ctxGet = (ctx as unknown as { get?(service: string): unknown }).get;
    if (typeof ctxGet === 'function' && (ctxGet as { defaultServicesGet?: boolean }).defaultServicesGet !== true) {
      const value = ctxGet(name);
      if (value !== undefined) return value;
    }
    // 测试常用 spread 覆盖服务：底座 get 只认构造时的快照，自有数据属性优先
    const own = Object.getOwnPropertyDescriptor(ctx, name);
    if (own !== undefined && 'value' in own) return own.value;
    return typeof ctxGet === 'function' ? ctxGet(name) : undefined;
  };
  hostCtx.on = (event: string, handler: (...args: unknown[]) => void, opts?: { global?: boolean }) =>
    (ctx as unknown as Context & { on(event: string, handler: (...args: unknown[]) => void, opts?: { global?: boolean }): void })
      .on(event, handler, opts);
  const host = createHostAdapter(hostCtx, logger);
  const prefs = new SessionPrefsStore({ path: `${env.home}/model-prefs.json`, logger });
  const manager = new SessionManager(host, config, logger, prefs, `${env.home}/workspace`);
  managers.push(manager);
  return manager;
}

function createManager(registry: Pick<DshAgentRegistry, 'get' | 'resume' | 'create'>, logger: Logger = createLogger()) {
  return createManagerWithCtx(registry, absentCtx(), logger);
}

/** 模拟重启后读盘：prefs 中记录的 sessionId */
function persistedId(): string | undefined {
  return prefsStore().getSessionId(KEY);
}

function createdIds(registry: { create: { mock: { calls: Array<[{ sessionId: string }]> } } }): string[] {
  return registry.create.mock.calls.map(([options]) => shortSessionId(String(options.sessionId)));
}

beforeEach(() => {
  agentSelections.clear();
  onAgentSelect = undefined;
  env.home = mkdtempSync(join(tmpdir(), 'qqterm-session-'));
  mkdirSync(join(env.home, 'workspace'), { recursive: true });
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.disposeAll()));
  rmSync(env.home, { recursive: true, force: true });
});

describe('getOrCreate — 对照组（主路径行为正确）', () => {
  it('全新用户：无映射 → 铸造 session- 前缀 id，resume miss 后创建并落盘', async () => {
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });

    const record = await createManager(registry).getOrCreate();

    expect(registry.resume).toHaveBeenCalledWith(expect.objectContaining({
      resumeSessionId: expect.stringMatching(/^session-/),
    }));
    expect(record.sessionId).toMatch(MINTED);
    expect(createdIds(registry)).toEqual([record.sessionId]);
    expect(persistedId()).toBe(record.sessionId);
  });

  it('prefs 已记录：resume 该 id 成功 → 不创建，映射不变', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));

    const record = await createManager(registry).getOrCreate();

    expect(record.sessionId).toBe('s:current');
    expect(registry.resume).toHaveBeenCalledTimes(1);
    expect(registry.create).not.toHaveBeenCalled();
  });

  it('session 当初的 preset 锁定：读取宿主会话 header，不采用部署默认', async () => {
    const prefs = prefsStore();
    prefs.setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const presets = {
      defaultId: 'current-preset', // 部署默认后来被 /preset 换过
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'current-preset' })),
      mount: vi.fn(async () => {}),
      serviceFor: () => undefined,
      list: vi.fn(async () => []),
    };
    const ctx = {
      ...hostCtxServices(),
      agentPresets: presets,
      sessionPersistence: {
        stat: async (id: string) => (id === 'session-current' ? { header: { agentPreset: 'locked-preset' } } : undefined),
      },
      get: (name: string) => {
        if (name === 'sessionPersistence') {
          return { stat: async (id: string) => (id === 'session-current' ? { header: { agentPreset: 'locked-preset' } } : undefined) };
        }
        return name === 'agentPresets' ? presets : undefined;
      },
      on: vi.fn(),
    } as unknown as Context;

    const record = await createManagerWithCtx(registry, ctx).getOrCreate();

    expect(record.agentPreset).toBe('locked-preset');
  });
});

describe('getOrCreate — E1 resume 失败按会话是否存在分流', () => {
  it('E1-1 会话在盘上但 resume 失败 → 不创建，错误记录后向上抛', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw corrupt(resumeSessionId); });
    const logger = createLogger();
    // 宿主自身（agent-loop restoreOrCreateConfigured）只在确认磁盘不存在时才 create
    const manager = createManagerWithCtx(registry, onDiskCtx('session-current'), logger);

    await expect(manager.getOrCreate()).rejects.toThrow(/EIO/);

    expect(registry.create).not.toHaveBeenCalled();
    expect(persistedId()).toBe('session-current'); // 映射不被改写，故障恢复后仍指向原会话
    expect(allLogText(logger)).toContain('EIO');
  });

  it('E1-3 存在性求证本身失败（持久化后端故障）→ 按存在处理，不重建', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const logger = createLogger();
    const flaky = persistenceCtx(async () => { throw new Error('EIO: persistence backend unavailable'); });

    await expect(
      createManagerWithCtx(registry, flaky, logger).getOrCreate(),
    ).rejects.toThrow(/not found/); // 向上抛原 resume 错误，而非求证错误
    expect(registry.create).not.toHaveBeenCalled();
    expect(allLogText(logger)).toContain('existence unknown');
  });

  it('E1-4 确认磁盘无此会话 → 即使 resume 报的是 IO 错误也允许首次创建', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw corrupt(resumeSessionId); });

    const record = await createManager(registry).getOrCreate();

    expect(record.sessionId).toMatch(MINTED);
    expect(createdIds(registry)).toEqual([record.sessionId]);
  });
});

describe('getOrCreate — E2 并发改写映射', () => {
  it('E2-1 resume 期间 /new 清空指针 → 不写占位 id，resume 失败后按候选 id 创建', async () => {
    const pending = deferred<DshAgentHandle>();
    const { registry } = createRegistry(() => pending.promise);
    const manager = createManager(registry);

    const creating = manager.getOrCreate();
    await vi.waitFor(() => expect(registry.resume).toHaveBeenCalled());
    const candidate = registry.resume.mock.calls[0]![0].resumeSessionId;
    await manager.remove(); // /new：清指针，不铸 id
    expect(persistedId()).toBeUndefined();
    pending.reject(notFound(candidate));
    const record = await creating;

    expect(record.sessionId).toBe(shortSessionId(candidate));
    expect(createdIds(registry)).toEqual([shortSessionId(candidate)]);
    expect(persistedId()).toBe(shortSessionId(candidate)); // 只落真实存在的会话
  });

  it('登记簿查不到命令 → unsupported，不执行', async () => {
    const execute = vi.fn();
    const ctx = {
      ...absentCtx(),
      commands: { find: () => undefined, execute },
    } as unknown as Context;
    const handle = fakeHandle('s1');
    const { registry } = createRegistry(async () => handle);
    const manager = createManagerWithCtx(registry, ctx);
    const record = await manager.getOrCreate();

    expect(await manager.runHostCommand(record.sessionId, 'compact')).toEqual({ kind: 'unsupported' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('参数拼成一行交给宿主，kind 与文本原样带回', async () => {
    const execute = vi.fn(async () => ({
      result: { kind: 'success' as const, text: 'Compacted 2 history items (~300 tokens).' },
    }));
    const ctx = {
      ...absentCtx(),
      commands: { find: () => ({ definitionId: '@deepseek-ai/dsh-command-compact' }), execute },
    } as unknown as Context;
    const handle = fakeHandle('s1');
    const { registry } = createRegistry(async () => handle);
    const manager = createManagerWithCtx(registry, ctx);
    const record = await manager.getOrCreate();

    expect(await manager.runHostCommand(record.sessionId, 'compact')).toEqual({
      kind: 'success',
      text: 'Compacted 2 history items (~300 tokens).',
    });
    expect(execute).toHaveBeenCalledWith(handle.agent, '/compact', [], expect.anything());

    await manager.runHostCommand(record.sessionId, 'host-command', ['ship it', 'now']);
    expect(execute).toHaveBeenLastCalledWith(handle.agent, '/host-command ship it now', [], expect.anything());
  });

  it('error kind 原样带回，插件不翻成败', async () => {
    const execute = vi.fn(async () => ({
      result: { kind: 'error' as const, text: 'Compaction cancelled.' },
    }));
    const ctx = {
      ...absentCtx(),
      commands: { find: () => ({ definitionId: 'x' }), execute },
    } as unknown as Context;
    const { registry } = createRegistry(async () => fakeHandle('s1'));
    const manager = createManagerWithCtx(registry, ctx);
    const record = await manager.getOrCreate();

    expect(await manager.runHostCommand(record.sessionId, 'compact')).toEqual({
      kind: 'error',
      text: 'Compaction cancelled.',
    });
  });

  it('宿主没给结果（execute 返回 undefined）算 unsupported', async () => {
    const execute = vi.fn(async () => undefined);
    const ctx = {
      ...absentCtx(),
      commands: { find: () => ({ definitionId: 'x' }), execute },
    } as unknown as Context;
    const { registry } = createRegistry(async () => fakeHandle('s1'));
    const manager = createManagerWithCtx(registry, ctx);
    const record = await manager.getOrCreate();

    expect(await manager.runHostCommand(record.sessionId, 'compact')).toEqual({ kind: 'unsupported' });
  });

  it('宿主抛错 → threw 带 message，并记 warn', async () => {
    const execute = vi.fn(async () => {
      throw new Error('boom');
    });
    const ctx = {
      ...absentCtx(),
      commands: { find: () => ({ definitionId: 'x' }), execute },
    } as unknown as Context;
    const { registry } = createRegistry(async () => fakeHandle('s1'));
    const logger = createLogger();
    const manager = createManagerWithCtx(registry, ctx, logger);
    const record = await manager.getOrCreate();

    expect(await manager.runHostCommand(record.sessionId, 'compact')).toEqual({
      kind: 'threw',
      message: 'boom',
    });
    expect(allLogText(logger)).toContain('host command failed: name=compact err=boom');
  });

  it('E2-2 /compact 拉起与普通消息并发 getOrCreate → singleflight 合并为一次 resume/create，无 agent 泄漏', async () => {
    const resumes: Array<Deferred<DshAgentHandle>> = [];
    const { registry, handles } = createRegistry(() => {
      const d = deferred<DshAgentHandle>();
      resumes.push(d);
      return d.promise;
    });
    const manager = createManager(registry);

    // 命令由功能层直接执行，与普通消息不串行
    const compacting = compactCommand({ manager } as unknown as CommandDeps).handler({
      name: 'compact',
      raw: '',
      text: '',
    });
    const messaging = manager.getOrCreate();
    await vi.waitFor(() => expect(resumes).toHaveLength(1));
    const candidate = registry.resume.mock.calls[0]![0].resumeSessionId;
    for (const d of resumes) d.reject(notFound(candidate));
    const [, record] = await Promise.all([compacting, messaging]);

    expect(resumes).toHaveLength(1);
    expect(createdIds(registry)).toEqual([record.sessionId]);
    expect(record.sessionId).toMatch(MINTED);
    expect(handles).toHaveLength(1); // 不再产生无人回收的多余 agent
    expect(manager.getSessionRecord()?.agent.id).toBe(shortSessionId(handles[0]!.agent.id));
  });

  it('E2-3 singleflight 失败时两个调用方都收到同一错误，且不残留在途记录', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw corrupt(resumeSessionId); });
    // 会话在盘上 → resume 失败不重建，整次调用以失败告终
    const manager = createManagerWithCtx(registry, onDiskCtx('session-current'));

    const first = manager.getOrCreate();
    const second = manager.getOrCreate();

    await expect(first).rejects.toThrow(/EIO/);
    await expect(second).rejects.toThrow(/EIO/);
    expect(registry.resume).toHaveBeenCalledTimes(1);

    // 在途记录已清理：下一次调用重新发起 resume
    await expect(manager.getOrCreate()).rejects.toThrow(/EIO/);
    expect(registry.resume).toHaveBeenCalledTimes(2);
  });
});

describe('getOrCreate — E3 连带（prefs 损坏导致映射丢失）', () => {
  it('E3-4 prefs 文件损坏 → 按全新会话铸造 id，且映射丢失留下可见日志', async () => {
    writeFileSync(join(env.home, 'model-prefs.json'), `{"overrides":{},"sessionIds":{"${KEY}":"session-cur`, 'utf8');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const logger = createLogger();

    const record = await createManager(registry, logger).getOrCreate();

    expect(record.sessionId).toMatch(MINTED);
    expect(registry.resume).toHaveBeenCalledWith(expect.objectContaining({
      resumeSessionId: expect.stringMatching(/^session-/),
    }));
    expect(allLogText(logger)).toMatch(/model-prefs\.json/); // 不再静默
  });
});

describe('getOrCreate — 会话创建/恢复后挂载到对应工作区', () => {
  /** 带 workspaceRegistry 的 ctx（sessionPersistence 缺省为「磁盘无会话」） */
  function workspaceCtx(workspaceRegistry: unknown): Context {
    return {
      ...hostCtxServices(),
      workspaceRegistry,
      get: (name: string) => {
        if (name === 'sessionPersistence') return { stat: async () => undefined };
        if (name === 'workspaceRegistry') return workspaceRegistry;
        return undefined;
      },
      on: vi.fn(),
    } as unknown as Context;
  }

  it('创建会话后挂载到该会话的工作目录（cwd 与 meta.cwd 同源，按主目录找到工作区）', async () => {
    const ws = {
      id: 'w-workspace',
      defaultEnvironmentId: 'env-workspace',
      attachSession: vi.fn().mockResolvedValue(undefined),
    };
    const workspaceRegistry = {
      list: () => [],
      environments: { mainDirectory: () => join(env.home, 'workspace') },
      resolveBySession: vi.fn(() => undefined),
      create: vi.fn().mockResolvedValue(ws),
    };
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, workspaceCtx(workspaceRegistry));

    const record = await manager.getOrCreate();

    // attach 是 fire-and-forget，等待其落到工作区
    const createdHostId = String(registry.create.mock.calls[0]![0].sessionId);
    await vi.waitFor(() => expect(ws.attachSession).toHaveBeenCalledWith(createdHostId));
    // 关键回归：cwd 必须等于 meta.cwd（会话自己的工作目录），而非 process.cwd()
    // 且不再传自定义标题：宿主按目录名生成显示名
    expect(workspaceRegistry.create).toHaveBeenCalledWith(`${env.home}/workspace`);
  });

  it('恢复会话时同样挂载（升级后老会话在下一次创建记录时补挂）', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const ws = {
      id: 'w-workspace',
      defaultEnvironmentId: 'env-workspace',
      attachSession: vi.fn().mockResolvedValue(undefined),
    };
    const workspaceRegistry = {
      list: () => [],
      environments: { mainDirectory: () => join(env.home, 'workspace') },
      resolveBySession: vi.fn(() => undefined),
      create: vi.fn().mockResolvedValue(ws),
    };
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, workspaceCtx(workspaceRegistry));

    const record = await manager.getOrCreate();

    expect(record.sessionId).toBe('s:current');
    await vi.waitFor(() => expect(ws.attachSession).toHaveBeenCalledWith('session-current'));
    // 目录来自内存 chatDir 的初值（测试注入的 fallbackWorkspacePath）
    expect(workspaceRegistry.create).toHaveBeenCalledWith(`${env.home}/workspace`);
  });
});

describe('agentPresets 可选 — 部署里没有注册表', () => {
  /**
   * 真实 Cordis 里服务未注入时属性访问会抛错，不是返回 undefined；
   * 两种形态都要能建会话。
   */
  function noRegistryCtx(shape: 'undefined' | 'throw'): Context {
    const ctx = {
      ...hostCtxServices(),
      get: () => undefined,
      on: vi.fn(),
    } as unknown as Context;
    Object.defineProperty(ctx, 'agentPresets', {
      configurable: true,
      get() {
        if (shape === 'throw') throw new Error('service "agentPresets" is not available');
        return undefined;
      },
    });
    return ctx;
  }

  it.each(['undefined', 'throw'] as const)('缺失形态 %s：建会话照常，/preset 报无可用', async (shape) => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, noRegistryCtx(shape));

    const record = await manager.getOrCreate();

    expect(record.sessionId).toMatch(MINTED);
    expect(record.agentPreset).toBeUndefined();
    expect(registry.create.mock.calls[0]![0]).not.toHaveProperty('setup');
    expect(await manager.listPresets()).toEqual([]);
    expect(manager.getEffectivePreset()).toBeUndefined();
    await expect(manager.setPresetOverride('standard')).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('真实 Cordis 形态：服务只能经 ctx.get 拿到（属性访问抛错）时照常可用', async () => {
    const presets = {
      defaultId: 'standard',
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'standard' })),
      mount: vi.fn(async () => {}),
      list: vi.fn(async () => [{ id: 'standard' }, { id: 'ptc' }]),
    };
    const ctx = {
      ...hostCtxServices(),
      get: (name: string) => (name === 'agentPresets' ? presets : undefined),
      on: vi.fn(),
    } as unknown as Context;
    // 不在 inject 里时，Cordis 代理的属性访问会直接抛
    Object.defineProperty(ctx, 'agentPresets', {
      configurable: true,
      get() { throw new Error('cannot get property "agentPresets" without inject'); },
    });

    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, ctx);

    expect(manager.presetsAvailable()).toBe(true);
    expect((await manager.listPresets()).map((entry) => entry.id)).toEqual(['standard', 'ptc']);
  });
});

describe('切换类操作 — 可重入', () => {
  /**
   * 带 agentPresets / settings 替身的 ctx：/preset 写核心默认值
   *
   * `settings.update` 与 `presets.defaultId` 联动，等价于核心「写入后默认值立即变化」。
   */
  function presetsCtx(): Context & {
    presets: { defaultId: string };
    settings: { update: ReturnType<typeof vi.fn> };
  } {
    const state = { defaultId: 'default' };
    const presets = {
      get defaultId(): string {
        return state.defaultId;
      },
      resolve: vi.fn(async (id?: string) => ({ id: id ?? state.defaultId })),
      mount: vi.fn(async () => {}),
      serviceFor: () => undefined,
      list: vi.fn(async () => []),
    };
    const settings = {
      update: vi.fn(async (_ns: string, patch: { selectedDefault?: string }) => {
        if (patch.selectedDefault !== undefined) state.defaultId = patch.selectedDefault;
      }),
    };
    const ctx = {
      ...hostCtxServices(),
      agentPresets: presets,
      settings,
      get: (name: string) => {
        if (name === 'sessionPersistence') return { stat: async () => undefined };
        if (name === 'agentPresets') return presets;
        if (name === 'settings') return settings;
        return undefined;
      },
      on: vi.fn(),
    } as unknown as Context;
    return Object.assign(ctx, { presets, settings });
  }

  it('模型：目标就是当前模型时不写选择、不 fork', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManager(registry);
    const record = await manager.getOrCreate();
    const before = record.sessionId;
    registry.create.mockClear();

    const outcome = await manager.setModelOverride({ provider: 'p', model: 'm' });

    expect(outcome).toMatchObject({ provider: 'p', model: 'm', unchanged: true });
    expect(registry.create).not.toHaveBeenCalled();
    expect(manager.getSessionRecord()?.sessionId).toBe(before);
  });

  it('preset：已开始的会话不能改当前，只能带 --default 改默认值', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const ctx = presetsCtx();
    const manager = createManagerWithCtx(registry, ctx);
    const started = await manager.getOrCreate();
    expect(started.agentPreset).toBe('default');

    const refused = await manager.setPresetOverride('beta');
    expect(refused).toEqual({ ok: false, reason: 'session-immutable' });
    expect(ctx.settings.update).not.toHaveBeenCalled();
    expect(manager.getEffectivePreset()).toBe('default');

    // 写核心 agent-preset-registry 的 selectedDefault，而不是按会话存待定值
    const outcome = await manager.setPresetOverride('beta', { writeDefault: true });

    expect(outcome).toEqual({ ok: true, presetId: 'beta', defaultChanged: true });
    expect(ctx.settings.update).toHaveBeenCalledWith('agent-preset-registry', { selectedDefault: 'beta' });
    // 已开始的会话保持自己的 preset，/new 之后的新会话才用它
    expect(started.agentPreset).toBe('default');
    expect(manager.getEffectivePreset()).toBe('default');

    await manager.remove();
    const fresh = await manager.getOrCreate();

    expect(fresh.agentPreset).toBe('beta');
  });

  it('新会话不继承旧会话的模型选择', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const ctx = {
      ...absentCtx(),
      llm: {
        listProviders: () => [{ id: 'p', name: 'p' }],
        listModels: async () => [{ id: 'other' }],
        resolveModelInfo: async () => ({}),
      },
    } as unknown as Context;
    const manager = createManagerWithCtx(registry, ctx);
    const created = await manager.getOrCreate();
    await manager.setModelOverride({ provider: 'p', model: 'other' });
    expect(manager.getEffectiveModel()).toEqual({ provider: 'p', model: 'other' });

    // 再 /new：新会话没有自己的选择，回核心默认
    await manager.remove();
    const fresh = await manager.getOrCreate();

    expect(fresh.sessionId).not.toBe(created.sessionId);
    expect(manager.getEffectiveModel()).toEqual({ provider: 'p', model: 'm' });
  });

  it('模型：没有活跃会话时只设待定值，带 --default 才写部署默认', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    let saved: { provider: string; model: string } = { provider: 'p', model: 'm' };
    const saveSelection = vi.fn(async (next: { provider: string; model: string }) => { saved = next; });
    const ctx = {
      ...hostCtxServices(),
      llm: {
        listProviders: () => [{ id: 'p', name: 'p' }],
        listModels: async () => [{ id: 'other' }],
        resolveModelInfo: async () => ({}),
      },
      agentDefaultModel: {
        currentSelection: () => saved,
        saveSelection,
      },
      on: vi.fn(),
    } as unknown as Context;
    const manager = createManagerWithCtx(registry, ctx);

    const pending = await manager.setModelOverride({ provider: 'p', model: 'other' });

    expect(pending).toMatchObject({ provider: 'p', model: 'other' });
    expect(saveSelection).not.toHaveBeenCalled();
    expect(manager.getEffectiveModel()).toEqual({ provider: 'p', model: 'other' });
    expect(registry.create).not.toHaveBeenCalled();
    expect(prefsStore().getSessionId(KEY)).toBeUndefined();

    const outcome = await manager.setModelOverride({ provider: 'p', model: 'other' }, { writeDefault: true });

    expect(outcome).toMatchObject({ provider: 'p', model: 'other', defaultChanged: true });
    expect(saveSelection).toHaveBeenCalledWith({ provider: 'p', model: 'other' });
  });

  it('模型：settings.yaml 固定默认模型时，写默认未生效就报默认失败', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    let saved: { provider: string; model: string } = { provider: 'p', model: 'm' };
    const saveSelection = vi.fn(async (next: { provider: string; model: string }) => { saved = next; });
    const ctx = {
      ...hostCtxServices(),
      llm: {
        listProviders: () => [{ id: 'p', name: 'p' }],
        listModels: async () => [{ id: 'm' }, { id: 'other' }],
        resolveModelInfo: async () => ({}),
      },
      agentDefaultModel: {
        currentSelection: () => saved,
        saveSelection,
      },
      on: vi.fn(),
    } as unknown as Context;
    const manager = createManagerWithCtx(registry, ctx);
    // 模拟 settings.yaml 的 agent-default-model 固定住默认模型：宿主默认写进去也不生效
    (manager as unknown as { host: { resolveDefault: () => { provider: string; model: string } } })
      .host.resolveDefault = () => ({ provider: 'p', model: 'm' });

    const outcome = await manager.setModelOverride({ provider: 'p', model: 'other' }, { writeDefault: true },
    );

    expect(outcome).toMatchObject({ provider: 'p', model: 'other', defaultError: '默认值仍是 p/m' });
    expect(outcome.defaultChanged).toBeUndefined();
    expect(saveSelection).toHaveBeenCalledWith({ provider: 'p', model: 'other' });
  });

  it('模型：没有活跃会话且路由不在模型目录时拒绝，不写默认值', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const saveSelection = vi.fn(async () => {});
    const ctx = {
      ...hostCtxServices(),
      llm: {
        listProviders: () => [{ id: 'p', name: 'p' }],
        listModels: async () => [{ id: 'm' }],
        resolveModelInfo: async () => ({}),
      },
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'p', model: 'm' }),
        saveSelection,
      },
      on: vi.fn(),
    } as unknown as Context;
    const manager = createManagerWithCtx(registry, ctx);

    const outcome = await manager.setModelOverride({ provider: 'p', model: 'nope' });

    expect(outcome.reason).toBe('unknown-model');
    expect(saveSelection).not.toHaveBeenCalled();
  });

  it('权限：没有会话时只设待定值，带 --default 才写部署默认预设', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const settings = { update: vi.fn(async () => {}) };
    const ctx = {
      ...hostCtxServices(),
      settings,
      on: vi.fn(),
      permissionPresets: {
        names: ['read-only', 'workspace-write'],
        optionOf: () => undefined,
        defaultPreset: 'read-only',
      },
    } as unknown as Context;
    const manager = createManagerWithCtx(registry, ctx);

    const pending = await manager.setPermissionPreset('workspace-write');

    expect(pending).toMatchObject({ ok: true, preset: 'workspace-write' });
    expect(settings.update).not.toHaveBeenCalled();
    expect(manager.getPermissionPreset()).toBe('workspace-write');
    expect(registry.create).not.toHaveBeenCalled();

    const outcome = await manager.setPermissionPreset('workspace-write', { writeDefault: true });

    expect(outcome).toMatchObject({ ok: true, preset: 'workspace-write', defaultChanged: true });
    expect(settings.update).toHaveBeenCalledWith('permission', { defaultPreset: 'workspace-write' });
  });

  it('权限：没有会话时目标等于部署默认值 → 已是当前，不重复写 settings', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const settings = { update: vi.fn(async () => {}) };
    const ctx = {
      ...hostCtxServices(),
      settings,
      on: vi.fn(),
      permissionPresets: {
        names: ['read-only'],
        optionOf: () => undefined,
        defaultPreset: 'read-only',
      },
    } as unknown as Context;
    const manager = createManagerWithCtx(registry, ctx);

    const outcome = await manager.setPermissionPreset('read-only');

    expect(outcome).toMatchObject({ ok: true, preset: 'read-only', unchanged: true });
    expect(settings.update).not.toHaveBeenCalled();
  });

  it('preset：没有会话时先改当前值，--default 才写默认且不重复写', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const ctx = presetsCtx();
    const manager = createManagerWithCtx(registry, ctx);

    const first = await manager.setPresetOverride('alpha');
    const second = await manager.setPresetOverride('alpha');
    const third = await manager.setPresetOverride('alpha', { writeDefault: true });

    expect(first).toEqual({ ok: true, presetId: 'alpha' });
    expect(second).toEqual({ ok: true, presetId: 'alpha', unchanged: true });
    expect(third).toEqual({ ok: true, presetId: 'alpha', defaultChanged: true });
    expect(ctx.settings.update).toHaveBeenCalledTimes(1);
    expect(ctx.settings.update).toHaveBeenCalledWith('agent-preset-registry', { selectedDefault: 'alpha' });
  });
});

describe('聊天会话（全 bot 一个）', () => {
  it('不同聊天窗口共用同一个聊天会话，只建一个 agent', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManager(registry);

    const first = await manager.getOrCreate();
    const second = await manager.getOrCreate();

    expect(second).toBe(first);
    expect(second.sessionId).toBe(first.sessionId);
    expect(createdIds(registry)).toHaveLength(1);
    expect(prefsStore().getSessionId(KEY)).toBe(first.sessionId);
  });

  it('/new 换后台会话后，所有窗口都跟着切到新会话', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManager(registry);

    const before = await manager.getOrCreate();
    await manager.remove();
    const after = await manager.getOrCreate();

    expect(after.sessionId).not.toBe(before.sessionId);
    expect(prefsStore().getSessionId(KEY)).toBe(after.sessionId);
  });

  it('/sessions 切到另一个后台会话后，所有窗口都续写它', async () => {
    prefsStore().setSessionId(KEY, 'session-a');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, onDiskCtx('session-a', 'session-b'));

    const before = await manager.getOrCreate();
    expect(before.sessionId).toBe('s:a');

    const outcome = await manager.switchSession('s:b');
    expect(outcome).toEqual({ ok: true });

    // 另一个窗口的下一条消息落在同一个（已切换的）聊天会话上
    const after = await manager.getOrCreate();
    expect(after.sessionId).toBe('s:b');
    expect(prefsStore().getSessionId(KEY)).toBe('s:b');
  });
});

const EFFORTS = [
  { id: 'off', name: 'Off' },
  { id: 'low', name: 'Low' },
  { id: 'high', name: 'High' },
  { id: 'max', name: 'Max' },
];

type HostSelectionState = { provider: string; model: string; reasoningEffort?: string };

interface EffortHost {
  ctx: Context;
  state: { pending: HostSelectionState | null; lastUsed: HostSelectionState | null; saved: HostSelectionState };
  selectModel: ReturnType<typeof vi.fn>;
}

/**
 * ctx 替身：llm 元数据 + 宿主的会话选择 / 部署默认选择
 *
 * - fakeAgent 的 `agent.model.select` 把会话选择记进 `state.pending`（下一轮生效）
 * - `sessionProjections.getProjections` 给出 modelSelection 的 lastUsed / next
 * - `agentDefaultModel.currentSelection` 给出部署默认选择
 */
function effortCtx(
  reasoning: Record<string, { efforts: typeof EFFORTS; defaultEffort?: string }>,
  extraModels: string[] = [],
): EffortHost {
  const state = {
    pending: null as HostSelectionState | null,
    lastUsed: null as HostSelectionState | null,
    saved: { provider: 'p', model: 'm' } as HostSelectionState,
  };
  const selectModel = vi.fn(async (request: HostSelectionState & { sessionId: string }) => {
    const selected: HostSelectionState = {
      provider: request.provider,
      model: request.model,
      ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
    };
    state.pending = selected;
    return { selected };
  });
  // 宿主 agent.model.select 的替身：会话下一轮生效，部署默认值由插件自己写
  onAgentSelect = (sessionId, selection) => { void selectModel({ sessionId, ...selection }); };
  const services: Record<string, unknown> = {
    ...hostCtxServices(),
    llm: {
      listProviders: () => [{ id: 'p', name: 'p' }],
      listModels: async (providerId: string) => [
        ...Object.keys(reasoning)
          .filter((key) => key.startsWith(`${providerId}/`))
          .map((key) => ({ id: key.slice(providerId.length + 1) })),
        ...extraModels.map((id) => ({ id })),
      ],
      resolveModelInfo: async (providerId: string, model: string) => {
        const info = reasoning[`${providerId}/${model}`];
        return info ? { reasoning: info } : {};
      },
    },
    sessionProjections: {
      getProjections: () => ({
        values: {
          modelSelection: { lastUsed: state.lastUsed, next: state.pending ?? state.lastUsed },
        },
      }),
    },
    agentDefaultModel: {
      currentSelection: () => state.saved,
      saveSelection: async (next: HostSelectionState) => { state.saved = next; },
    },
  };
  const ctx = {
    ...services,
    get: (name: string) => services[name],
    on: vi.fn(),
  } as unknown as Context;
  return { ctx, state, selectModel };
}

/** registry.create 最近一次收到的 agentOptions */
function lastAgentOptions(registry: { create: { mock: { calls: unknown[][] } } }): Record<string, unknown> | undefined {
  const call = registry.create.mock.calls.at(-1)?.[0] as { agentOptions?: Record<string, unknown> } | undefined;
  return call?.agentOptions;
}

describe('思考强度 — 宿主选择与重建', () => {
  const REASONING = { 'p/m': { efforts: EFFORTS, defaultEffort: 'high' } };

  it('未显式设置时档位跟随模型默认，创建不携带模型选择', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx(REASONING);
    const manager = createManagerWithCtx(registry, host.ctx);

    await manager.getOrCreate();

    expect(lastAgentOptions(registry)).toBeUndefined();
    expect(await manager.getEffortView()).toMatchObject({
      defaulted: true,
      current: { id: 'high', name: 'High' },
    });
  });

  it('显式选中模型默认档位视为未变化，不写宿主', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx(REASONING);
    const manager = createManagerWithCtx(registry, host.ctx);
    await manager.getOrCreate();

    expect(await manager.selectEffort('high')).toMatchObject({
      ok: true,
      effort: 'high',
      unchanged: true,
    });
    expect(host.selectModel).not.toHaveBeenCalled();
  });

  it('切换档位走宿主 selectModel，当前会话下一轮生效、不重建', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx(REASONING);
    const manager = createManagerWithCtx(registry, host.ctx);
    await manager.getOrCreate();

    const outcome = await manager.selectEffort('max');

    expect(outcome).toMatchObject({ ok: true, effort: 'max' });
    expect(host.selectModel).toHaveBeenCalledWith({
      sessionId: expect.any(String),
      provider: 'p',
      model: 'm',
      reasoningEffort: 'max',
    });
    expect(await manager.getEffortView()).toMatchObject({
      defaulted: false,
      current: { id: 'max', name: 'Max' },
    });

    // 宿主下一轮请求嗅探的是 model/selection，不 fork：仍用同一个 agent
    await manager.getOrCreate();
    expect(registry.create).toHaveBeenCalledTimes(1);
  });

  it('换模型时把当前档位带过去；目标模型不支持就交回它的默认', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx({
      ...REASONING,
      'p/m2': { efforts: EFFORTS },
      'p/narrow': { efforts: [{ id: 'low', name: 'Low' }] },
    });
    const manager = createManagerWithCtx(registry, host.ctx);
    await manager.getOrCreate();
    await manager.selectEffort('max');
    host.selectModel.mockClear();

    // 新模型同样支持 max：连档位一起传，宿主不会把它当成「模型默认」
    await manager.setModelOverride({ provider: 'p', model: 'm2' });
    expect(host.selectModel).toHaveBeenLastCalledWith({
      sessionId: expect.any(String),
      provider: 'p',
      model: 'm2',
      reasoningEffort: 'max',
    });

    // 新模型只有 low：丢弃档位，不拿一个不存在的选项去撞宿主
    await manager.setModelOverride({ provider: 'p', model: 'narrow' });
    expect(host.selectModel).toHaveBeenLastCalledWith({
      sessionId: expect.any(String),
      provider: 'p',
      model: 'narrow',
    });
  });

  it('改思考强度只写会话选择，带 --default 才写部署默认', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx(REASONING);
    const manager = createManagerWithCtx(registry, host.ctx);
    await manager.getOrCreate();

    await manager.selectEffort('max');
    expect(host.state.saved).toEqual({ provider: 'p', model: 'm' });
    expect(await manager.getEffortView()).toMatchObject({ current: { id: 'max' } });

    const outcome = await manager.selectEffort('max', { writeDefault: true });

    expect(outcome).toMatchObject({ ok: true, effort: 'max', defaultChanged: true });
    expect(host.state.saved).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'max' });
  });

  it('恢复默认交回模型默认档位，宿主选择里不再带 reasoningEffort', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx(REASONING);
    const manager = createManagerWithCtx(registry, host.ctx);
    await manager.getOrCreate();
    await manager.selectEffort('max');

    const outcome = await manager.selectEffort(undefined);

    expect(outcome).toMatchObject({ ok: true, effort: 'high' });
    expect(host.selectModel).toHaveBeenLastCalledWith({
      sessionId: expect.any(String),
      provider: 'p',
      model: 'm',
    });
    expect(await manager.getEffortView()).toMatchObject({
      defaulted: true,
      current: { id: 'high' },
    });
  });

  it('换成不支持思考强度的模型时不显示档位，选择里不带档位', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx(REASONING, ['plain']);
    const manager = createManagerWithCtx(registry, host.ctx);
    await manager.getOrCreate();
    await manager.selectEffort('max');

    await manager.setModelOverride({ provider: 'p', model: 'plain' });

    expect(await manager.getEffortView()).toEqual({ defaulted: true });

    await manager.getOrCreate();
    expect(host.state.pending).toEqual({ provider: 'p', model: 'plain' });
  });

  it('未知档位与不支持思考强度的模型都拒绝写入', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx(REASONING, ['plain']);
    const manager = createManagerWithCtx(registry, host.ctx);
    await manager.getOrCreate();

    expect(await manager.selectEffort('turbo')).toMatchObject({
      ok: false,
      reason: 'unknown-effort',
    });
    expect(host.selectModel).not.toHaveBeenCalled();

    await manager.setModelOverride({ provider: 'p', model: 'plain' });
    expect(await manager.selectEffort('high')).toEqual({ ok: false, reason: 'unsupported' });
  });

  it('没有会话时把强度记成待定值，带 --default 才写部署默认', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx(REASONING);
    const manager = createManagerWithCtx(registry, host.ctx);

    expect(await manager.selectEffort('max')).toMatchObject({ ok: true, effort: 'max' });
    expect(host.selectModel).not.toHaveBeenCalled();
    expect(host.state.saved).toEqual({ provider: 'p', model: 'm' });
    expect(registry.create).not.toHaveBeenCalled();
    // 视图读的是同一份待定值
    expect(await manager.getEffortView()).toMatchObject({
      current: { id: 'max' },
      defaulted: false,
    });

    const outcome = await manager.selectEffort('max', { writeDefault: true });

    expect(outcome).toMatchObject({ ok: true, effort: 'max', defaultChanged: true });
    expect(host.state.saved).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'max' });
  });

  it('改默认思考强度后重读未生效时如实报默认失败', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx(REASONING);
    const manager = createManagerWithCtx(registry, host.ctx);
    await manager.getOrCreate();
    // 保存返回成功但没有真正落地：回执不能报默认已切换
    (host.ctx as unknown as { agentDefaultModel: { saveSelection: () => Promise<void> } })
      .agentDefaultModel.saveSelection = async () => {};

    const outcome = await manager.selectEffort('max', { writeDefault: true });

    expect(outcome).toMatchObject({ ok: true, effort: 'max', defaultError: '默认值仍是模型默认' });
    expect(outcome.defaultChanged).toBeUndefined();
  });

  it('模型与档位写进会话选择，不经过 sessionController', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx({ ...REASONING, 'p/m2': { efforts: EFFORTS, defaultEffort: 'high' } });
    const manager = createManagerWithCtx(registry, host.ctx);
    const record = await manager.getOrCreate();
    const hostId = String(registry.create.mock.calls[0]![0].sessionId);

    expect(await manager.setModelOverride({ provider: 'p', model: 'm2' }))
      .toMatchObject({ provider: 'p', model: 'm2' });
    expect(agentSelections.get(hostId)).toEqual({ provider: 'p', model: 'm2' });

    // low 不是 m2 的默认档位（high），会真正写一条会话选择
    expect(await manager.selectEffort('low')).toMatchObject({ ok: true, effort: 'low' });
    expect(agentSelections.get(hostId)).toEqual({ provider: 'p', model: 'm2', reasoningEffort: 'low' });
    // 不带 --default 不改部署默认值
    expect(host.state.saved).toEqual({ provider: 'p', model: 'm' });

    expect(await manager.selectEffort('low', { writeDefault: true }))
      .toMatchObject({ ok: true, effort: 'low', defaultChanged: true });
    expect(host.state.saved).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'low' });
  });

  it('同一会话并发的模型切换串行执行（后一次不会拿着旧选择校验）', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const host = effortCtx({ ...REASONING, 'p/m2': { efforts: EFFORTS }, 'p/narrow': { efforts: EFFORTS } });
    const manager = createManagerWithCtx(registry, host.ctx);
    await manager.getOrCreate();

    // 第一次切换卡在模型目录校验上，第二次必须等它写完才能开始
    const gate = deferred<void>();
    const llm = (host.ctx as unknown as { llm: { listModels: (providerId: string) => Promise<unknown[]> } }).llm;
    const catalog = llm.listModels;
    let active = 0;
    let peak = 0;
    llm.listModels = async (providerId: string) => {
      active += 1;
      peak = Math.max(peak, active);
      await gate.promise;
      active -= 1;
      return catalog(providerId);
    };

    const first = manager.setModelOverride({ provider: 'p', model: 'm2' });
    const second = manager.setModelOverride({ provider: 'p', model: 'narrow' });
    gate.resolve(undefined);
    await Promise.all([first, second]);

    expect(peak).toBe(1);
    expect(host.state.pending).toEqual({ provider: 'p', model: 'narrow' });
  });
});

describe('restoreCurrentSession — 启动恢复上次会话', () => {
  it('没有指针：不动宿主，返回 none', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);

    expect(await manager.restoreCurrentSession()).toEqual({ kind: 'none' });
    expect(registry.resume).not.toHaveBeenCalled();
    expect(registry.create).not.toHaveBeenCalled();
  });

  it('盘上还在：接回会话', async () => {
    const prefs = prefsStore();
    prefs.setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, onDiskCtx('session-current'));

    const outcome = await manager.restoreCurrentSession();

    expect(outcome).toEqual({ kind: 'ok', sessionId: 's:current' });
    expect(registry.resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: 'session-current' }));
    expect(await manager.getStatus()).toMatchObject({ active: true, sessionId: 's:current' });
  });

  it('盘上已不存在：不 resume、不创建，清除死指针并返回 none', async () => {
    prefsStore().setSessionId(KEY, 'session-gone');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, absentCtx());

    expect(await manager.restoreCurrentSession()).toEqual({ kind: 'none' });
    expect(registry.resume).not.toHaveBeenCalled();
    expect(registry.create).not.toHaveBeenCalled();
    // 不清掉的话 /sessions 会把它当冷行列出来，恢复链接却永远失败
    expect(prefsStore().getSessionId(KEY)).toBeUndefined();
  });

  it('另一个客户端占着写句柄：返回 failed/locked 且带上通知目标', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async () => {
      throw Object.assign(new Error('session is already owned by another writer'), { name: 'SessionAlreadyOwnedError' });
    });
    const manager = createManagerWithCtx(registry, onDiskCtx('session-current'));

    const outcome = await manager.restoreCurrentSession();

    expect(outcome).toMatchObject({ kind: 'failed', sessionId: 'session-current', locked: true });
    // 不重建：同 id 重建会把会话写进两个 project 目录
    expect(registry.create).not.toHaveBeenCalled();
    expect(await manager.getStatus()).toMatchObject({ active: false });
  });
});


describe('workspace/session-archived — 外部归档清指针', () => {
  it('订阅宿主事件：根作用域的监听器必须带 global', () => {
    const { ctx, registrations } = archiveCtx();
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    createManagerWithCtx(registry, ctx);

    expect(registrations).toContainEqual({
      event: 'workspace/session-archived',
      options: { global: true },
    });
  });

  it('清掉所有指向该会话的指针，别的会话不动', async () => {
    const prefs = prefsStore();
    prefs.setSessionId(KEY, 's:archived');
    prefs.setSessionId('qqterm:app1:c2c:user1', 's:archived');
    prefs.setSessionId('qqterm:app1:other', 's:keep');
    const { ctx } = archiveCtx();
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, ctx);

    await manager.handleSessionArchived('s:archived');

    expect(prefsStore().getSessionId(KEY)).toBeUndefined();
    expect(prefsStore().getSessionId('qqterm:app1:c2c:user1')).toBeUndefined();
    expect(prefsStore().getSessionId('qqterm:app1:other')).toBe('s:keep');
  });

  it('外部归档只摘本进程指针，不自行取消或释放宿主会话', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const { ctx } = archiveCtx();
    const held = fakeHandle('session-current');
    const { registry } = createRegistry(async () => held);
    const manager = createManagerWithCtx(registry, ctx);
    await manager.getOrCreate();

    await manager.handleSessionArchived('s:current');

    expect(held.agent.cancel).not.toHaveBeenCalled();
    expect(held.dispose).not.toHaveBeenCalled();
    expect(await manager.getStatus()).toMatchObject({ active: false });
  });

  it('宿主派发事件：监听器同步清掉指针', async () => {
    prefsStore().setSessionId(KEY, 's:current');
    const { ctx, handlers } = archiveCtx();
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    createManagerWithCtx(registry, ctx);

    handlers.get('workspace/session-archived')!({ sessionId: 'session-current' });

    // 事件在 workspace 写队列里派发：同步部分必须先完成，不能等 dispose
    expect(prefsStore().getSessionId(KEY)).toBeUndefined();
  });

  it('归档当前会话：事件先清掉指针，回执只报成功', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const { ctx } = archiveCtx();
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, ctx);
    await manager.getOrCreate();

    const outcome = await manager.archiveSession('s:current');

    expect(outcome).toEqual({ ok: true });
    expect(prefsStore().getSessionId(KEY)).toBeUndefined();
  });

  it('启动恢复：指针指向已归档的会话时不接回，清指针返回 none', async () => {
    prefsStore().setSessionId(KEY, 's:archived');
    const { ctx } = archiveCtx({ archived: ['session-archived'] });
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, ctx);

    expect(await manager.restoreCurrentSession()).toEqual({ kind: 'none' });
    expect(registry.resume).not.toHaveBeenCalled();
    expect(registry.create).not.toHaveBeenCalled();
    expect(prefsStore().getSessionId(KEY)).toBeUndefined();
  });
});

describe('liveJobCount — 会话名下的后台任务', () => {
  /** persistence 替身上补一个 jobs 服务：adapter 只从 ctx.get 软读 */
  function jobsCtx(
    stat: (id: string) => Promise<{ header?: { agentPreset?: string } } | undefined>,
    jobs: unknown,
  ): Context {
    const base = persistenceCtx(stat);
    const get = (base as unknown as { get: (name: string) => unknown }).get;
    return { ...base, get: (name: string) => (name === 'jobs' ? jobs : get(name)) } as unknown as Context;
  }

  it('有会话：按当前会话 id 数它名下的任务', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const jobs = { list: vi.fn(() => [{ owner: 'session-current', status: 'running' }]) };
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, jobsCtx(async () => ({ header: {} }), jobs));
    await manager.restoreCurrentSession();

    expect(manager.liveJobCount()).toBe(1);
    expect(jobs.list).toHaveBeenCalledWith('session-current');
  });

  it('没有会话：按 0，不去查宿主', () => {
    const jobs = { list: vi.fn() };
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, jobsCtx(async () => undefined, jobs));

    expect(manager.liveJobCount()).toBe(0);
    expect(jobs.list).not.toHaveBeenCalled();
  });
});

describe('stopSessionActivity / stopAllActivity — 停止生成与后台任务', () => {
  /** persistence 替身上补 jobs 服务；kill 请求按会话配置 */
  function stopCtx(
    jobs: unknown,
    stat: (id: string) => Promise<{ header?: { agentPreset?: string } } | undefined> = async () => ({ header: {} }),
  ): Context {
    const base = persistenceCtx(stat);
    const get = (base as unknown as { get: (name: string) => unknown }).get;
    return { ...base, get: (name: string) => (name === 'jobs' ? jobs : get(name)) } as unknown as Context;
  }

  it('先 cancel 生成再 kill 任务，回执按受理数算', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const order: string[] = [];
    const jobs = {
      list: vi.fn((sessionId: string) => {
        order.push('list');
        return sessionId === 'session-current' ? [{ id: 'job-a', owner: 'session-current', status: 'running' }] : [];
      }),
      kill: vi.fn(() => {
        order.push('kill');
        return 'requested' as const;
      }),
    };
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, stopCtx(jobs));
    const record = await manager.getOrCreate();
    const rawAgent = allHandles.at(-1)!.agent;
    rawAgent.status = 'running';
    const cancel = rawAgent.cancel as unknown as ReturnType<typeof vi.fn>;
    cancel.mockImplementation(() => { order.push('cancel'); });

    expect(manager.stopSessionActivity(record.sessionId)).toEqual({ cancelled: true, jobs: 1 });
    expect(cancel).toHaveBeenCalledWith({ kind: 'user' });
    expect(jobs.kill).toHaveBeenCalledWith('job-a', 'session-current', '用户执行 /stop');
    expect(order).toEqual(['cancel', 'list', 'kill']);
  });

  it('空闲会话也能停后台任务，回执 cancelled=false', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const jobs = {
      list: vi.fn(() => [{ id: 'job-a', owner: 'session-current', status: 'running' }]),
      kill: vi.fn(() => 'requested' as const),
    };
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, stopCtx(jobs));
    const record = await manager.getOrCreate();

    expect(manager.stopSessionActivity(record.sessionId)).toEqual({ cancelled: false, jobs: 1 });
    expect(allHandles.at(-1)!.agent.cancel).not.toHaveBeenCalled();
  });

  it('没有获取过的会话按没有处理，不去查宿主', () => {
    const jobs = { list: vi.fn(), kill: vi.fn() };
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, stopCtx(jobs));

    expect(manager.stopSessionActivity('s:missing')).toEqual({ cancelled: false, jobs: 0 });
    expect(jobs.list).not.toHaveBeenCalled();
  });

  it('没有 jobs 服务时只停生成，任务数为 0', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, absentCtx());
    const record = await manager.getOrCreate();
    const raw = registry.get('session-current') as unknown as { status: 'running' };
    raw.status = 'running';

    expect(manager.stopSessionActivity(record.sessionId)).toEqual({ cancelled: true, jobs: 0 });
  });

  it('stopAllActivity：只中止正在生成的会话，但所有已获取会话的后台任务都停', async () => {
    prefsStore().setSessionId(KEY, 'session-current');
    const jobs = {
      list: vi.fn((sessionId: string) => (sessionId === 'session-other'
        ? [{ id: 'job-b', owner: 'session-other', status: 'running' }]
        : [])),
      kill: vi.fn(() => 'requested' as const),
    };
    const otherAgent = fakeAgent('session-other');
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    registry.get = vi.fn((id: string) => (id === 'session-other' ? otherAgent : undefined));
    registry.list = vi.fn(() => [otherAgent]);
    const manager = createManagerWithCtx(registry, stopCtx(jobs));
    const current = await manager.getOrCreate();
    const currentRaw = allHandles.at(-1)!.agent;
    currentRaw.status = 'running';
    registry.list = vi.fn(() => [currentRaw, otherAgent]);
    const switched = await manager.switchSession('s:other', { openOnly: true });
    expect(switched.ok).toBe(true);

    expect(manager.stopAllActivity()).toEqual({ cancelled: [current.sessionId], jobs: 1 });
    expect(currentRaw.cancel).toHaveBeenCalledWith({ kind: 'user' });
    expect(otherAgent.cancel).not.toHaveBeenCalled();
    expect(jobs.kill).toHaveBeenCalledWith('job-b', 'session-other', '用户执行 /stop');
  });

  it('stopAllActivity：没有已获取会话时两项都为空', () => {
    const jobs = { list: vi.fn(), kill: vi.fn() };
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, stopCtx(jobs));

    expect(manager.stopAllActivity()).toEqual({ cancelled: [], jobs: 0 });
    expect(jobs.list).not.toHaveBeenCalled();
  });

});

describe('getTurnProgress — 生成中的现场', () => {
  /** 已获取会话的事件流由用例提供；resume 成功即进入 records */
  function progressManager(events: RawSessionEvent[]) {
    prefsStore().setSessionId(KEY, 'session-live');
    const { registry } = createRegistry(async ({ resumeSessionId }) => ({
      agent: {
        ...fakeAgent(resumeSessionId),
        status: 'running',
        session: { id: resumeSessionId, readEvents: async () => events },
      } as DshAgent,
      dispose: vi.fn(async () => {}),
    }));
    return createManager(registry);
  }

  it('工具还没返回：给出步骤、工具名与本轮耗时', async () => {
    const startedAt = Date.now() - 65_000;
    const events: RawSessionEvent[] = [
      { type: 'turn/start', time: startedAt, data: {} },
      { type: 'step/start', time: startedAt + 100, data: { turn: 1, step: 2 } },
      { type: 'tool/call', time: Date.now() - 12_000, data: { turn: 1, step: 2, callId: 'c1', name: 'read' } },
    ];
    const manager = progressManager(events);
    await manager.getOrCreate();

    const progress = await manager.getTurnProgress();
    expect(progress).toMatchObject({ step: 2, waiting: 'tool', toolName: 'read' });
    expect(progress?.elapsedMs).toBeGreaterThanOrEqual(65_000);
  });

  it('工具返回后等待模型，并把重试退避带出来', async () => {
    const startedAt = Date.now() - 30_000;
    const resultAt = Date.now() - 8_000;
    const events: RawSessionEvent[] = [
      { type: 'turn/start', time: startedAt, data: {} },
      { type: 'step/start', time: startedAt, data: { step: 1 } },
      { type: 'tool/call', time: startedAt + 1000, data: { callId: 'c1', name: 'grep' } },
      { type: 'tool/result', time: resultAt, data: { message: { source: { callId: 'c1' }, isError: false } } },
      { type: 'llm/retry', time: Date.now() - 1000, data: { retry: 2, delayMs: 5000 } },
    ];
    const manager = progressManager(events);
    await manager.getOrCreate();

    const progress = await manager.getTurnProgress();
    expect(progress).toMatchObject({ step: 1, waiting: 'model', retry: { attempt: 2, delayMs: 5000 } });
    expect(progress?.waitingSince).toBe(resultAt);
    expect(progress?.toolName).toBeUndefined();
  });

  it('重试已开始后不再显示退避', async () => {
    const startedAt = Date.now() - 20_000;
    const events: RawSessionEvent[] = [
      { type: 'turn/start', time: startedAt, data: {} },
      { type: 'step/start', time: startedAt, data: { step: 1 } },
      { type: 'llm/retry', time: startedAt + 1000, data: { retry: 1, delayMs: 2000 } },
      { type: 'llm/retry-started', time: startedAt + 3000, data: { retry: 1 } },
    ];
    const manager = progressManager(events);
    await manager.getOrCreate();

    expect((await manager.getTurnProgress())?.retry).toBeUndefined();
  });

  it('本轮已结束或日志缺时间时返回 undefined', async () => {
    const closed: RawSessionEvent[] = [
      { type: 'turn/start', time: Date.now() - 1000, data: {} },
      { type: 'turn/end', time: Date.now(), data: { reason: 'completed' } },
    ];
    const manager = progressManager(closed);
    await manager.getOrCreate();
    expect(await manager.getTurnProgress()).toBeUndefined();
  });
});

// ── 工作树：/new --worktree 显式开树（宿主 worktrees 服务，可选） ──

interface WorktreeTree {
  path: string;
  branch: string;
  baseCommit: string;
  repositoryRoot: string;
}

/** 造一个主仓库（.git 是目录） */
function makeRepo(): string {
  const repo = join(env.home, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  return repo;
}

/** 宿主的 worktrees.create 会在树目录里写 `.git` 指针；工作区归一靠它认出这是树 */
function materializeTree(tree: WorktreeTree): WorktreeTree {
  mkdirSync(tree.path, { recursive: true });
  writeFileSync(join(tree.path, '.git'), `gitdir: ${join(tree.repositoryRoot, '.git', 'worktrees', tree.branch)}\n`);
  return tree;
}

interface WorktreeOptions {
  create?: (...args: unknown[]) => Promise<WorktreeTree>;
  restore?: (request: WorktreeTree) => Promise<{ path: string; branchRecreated: boolean }>;
  /** sessionProjections 替身：只处理 worktree 投影 */
  projection?: (key: string) => unknown;
  /** chatDir 的 HEAD（默认 main @ 6b1f02c…）；null = 读不到（非仓库 / 超时） */
  head?: { commit: string; branch?: string } | null;
}

function worktreeCtx(options: WorktreeOptions = {}) {
  const base = hostCtxServices() as Record<string, unknown>;
  // 宿主建树后会把会话的运行目录切到树里（workingDirectory.set）；这里同样模拟，
  // 否则 sessionDirectory 只剩 header.cwd，测不到「/get 跟运行目录走」
  let liveDir: string | undefined;
  const create = vi.fn(async (...args: unknown[]) => {
    if (options.create === undefined) throw new Error('unexpected worktrees.create');
    const tree = await options.create(...args);
    if (tree.path) liveDir = tree.path;
    return tree;
  });
  const restore = vi.fn(options.restore ?? (async (request: WorktreeTree) => ({
    path: request.path,
    branchRecreated: false,
  })));
  const head = options.head === undefined ? { commit: '6b1f02c0ffee1234', branch: 'main' } : options.head;
  const subprocess = {
    resolveExecutable: async () => 'git',
    spawn: (spec: { argv: readonly string[] }) => {
      const isRef = spec.argv.includes('symbolic-ref');
      const text = head === null ? '' : (isRef ? (head.branch ?? '') : head.commit);
      return {
        collected: { stdout: { readFrom: () => ({ text }) } },
        done: Promise.resolve({ exitCode: head === null ? 1 : 0 }),
        terminate: () => {},
        waitForExit: async () => undefined,
      };
    },
  };
  const services = {
    ...base,
    subprocess,
    workingDirectory: {
      get: (session: unknown) => liveDir
        ?? (session as { header?: { cwd?: string } } | undefined)?.header?.cwd,
    },
    sessionProjections: {
      getProjections: (_session: unknown, keys?: readonly string[]) => {
        const values: Record<string, unknown> = {};
        for (const key of keys ?? ['worktree']) {
          const value = options.projection?.(key);
          if (value === undefined) continue;
          if (key === 'worktree' && typeof value === 'object' && Array.isArray((value as { created?: unknown }).created)) {
            values.worktree = (value as { created: unknown[] }).created;
          } else {
            values[key] = value;
          }
        }
        return { values };
      },
    },
    worktrees: { create, restore },
  };
  const ctx = {
    ...services,
    get: (name: string) => (services as Record<string, unknown>)[name],
    on: vi.fn(),
  } as unknown as Context;
  return { ctx, create, restore };
}

describe('getOrCreate — 新会话开在工作树里', () => {
  it('/new --worktree 之后新建会话：从当前分支拉出，落在树路径', async () => {
    const repo = makeRepo();
    const tree: WorktreeTree = {
      path: join(repo, '.agents', 'worktrees', 'dsh-1a2b3c4d-9f0e'),
      branch: 'dsh-1a2b3c4d-9f0e',
      baseCommit: '6b1f02c0ffee1234',
      repositoryRoot: repo,
    };
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const { ctx, create } = worktreeCtx({
      create: async () => materializeTree(tree),
      projection: (key) => (key === 'worktree' ? { created: [{ worktree: tree, owned: true }] } : undefined),
    });
    const manager = createManagerWithCtx(registry, ctx);
    await manager.changeChatDirectory(repo);
    await manager.setWorktreeMode(true);

    const opened = await manager.getOrCreateResult();
    const record = opened.record;

    expect(create).toHaveBeenCalledTimes(1);
    // 基点是 chatDir 的 HEAD 全 sha：detached 也安全，宿主在仓库根也能解析
    expect(create.mock.calls[0]![1]).toEqual({ from: '6b1f02c0ffee1234' });
    // header.cwd 必须是仓库根：树的池与 .git/worktrees 登记都落在它下面
    const createdWith = registry.create.mock.calls[0]![0] as unknown as { meta?: { cwd?: string } };
    expect(createdWith.meta?.cwd).toBe(repo);
    // 落点是工作区（主仓库），会话的运行目录才是树
    expect(manager.chatDirectory()).toBe(repo);
    expect(prefsStore().getDirectory(KEY)).toBe(repo);
    // /status 的工作区仍是主仓库（与 /sessions 分组同源），这里的分支事实也取主仓库的，
    // live 目录只留给 /get、/ls。展示层在树会话里只给树的分支，不在这里顶替
    expect((await manager.chatWorkspaceInfo())?.path).toBe(repo);
    expect((await manager.chatWorkspaceInfo())?.branch).toBe('main');
    expect((await manager.currentWorkspaceInfo())?.path).toBe(tree.path);
    expect(opened.worktreeReceipt).toEqual({
      baseCommit: tree.baseCommit,
      parent: 'main',
    });
    expect(manager.worktreeOf()).toEqual({
      branch: tree.branch,
      baseCommit: tree.baseCommit,
      path: tree.path,
    });
    expect(manager.hasWorktree(record.sessionId)).toBe(true);
    // 开关只对这一个新会话有效：建好就复位，不会带给下一条
    expect(manager.pendingWorktreeEnabled()).toBe(false);

    // 第二条消息复用同一个会话，不会二次建树
    const again = await manager.getOrCreate();
    expect(again).toBe(record);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('清指针（/new 走同一条路）不清新会话开关', async () => {
    const repo = makeRepo();
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, worktreeCtx().ctx);
    await manager.changeChatDirectory(repo);
    await manager.setWorktreeMode(true);
    await manager.setTeamMode(true);

    await manager.remove();

    expect(manager.pendingWorktreeEnabled()).toBe(true);
    expect(manager.pendingTeamEnabled()).toBe(true);
  });

  it('查看视图的当前值：有会话取会话，没有会话取待定值', async () => {
    const repo = makeRepo();
    const tree: WorktreeTree = {
      path: join(repo, '.agents', 'worktrees', 'dsh-x'),
      branch: 'dsh-x',
      baseCommit: '6b1f02c0ffee1234',
      repositoryRoot: repo,
    };
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const { ctx } = worktreeCtx({
      create: async () => materializeTree(tree),
      projection: (key) => (key === 'worktree' ? { created: [{ worktree: tree, owned: true }] } : undefined),
    });
    const manager = createManagerWithCtx(registry, ctx);
    await manager.changeChatDirectory(repo);

    await manager.setWorktreeMode(true);
    expect(manager.getWorktreeSettings()).toEqual({ hasSession: false, current: true });

    await manager.getOrCreate();
    expect(manager.getWorktreeSettings()).toEqual({ hasSession: true, current: true });
    expect(manager.getTeamSettings()).toEqual({ hasSession: true, current: false });
  });

  it('有当前会话时 /worktree 回绝，不改工作树状态与待定值；清指针后可重新预设', async () => {
    const repo = makeRepo();
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, worktreeCtx().ctx);
    await manager.changeChatDirectory(repo);
    await manager.getOrCreate();
    expect(manager.getWorktreeSettings()).toEqual({ hasSession: true, current: false });

    expect(manager.setWorktreeMode(true)).toBe('不支持修改当前会话的工作树');
    expect(manager.getWorktreeSettings()).toEqual({ hasSession: true, current: false });
    expect(manager.pendingWorktreeEnabled()).toBe(false);

    await manager.remove();
    expect(manager.setWorktreeMode(true)).toBeUndefined();
    expect(manager.pendingWorktreeEnabled()).toBe(true);
  });

  it('读不到 HEAD 时工作区信息没有分支字段，其余照旧', async () => {
    const repo = makeRepo();
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const { ctx } = worktreeCtx({ head: null });
    const manager = createManagerWithCtx(registry, ctx);
    await manager.changeChatDirectory(repo);

    const info = await manager.chatWorkspaceInfo();
    expect(info?.path).toBe(repo);
    expect(info?.missing).toBe(false);
    expect(info?.branch).toBeUndefined();
  });

  it('建树失败：会话不接回、指针不落盘，意图保留可重试', async () => {
    const repo = makeRepo();
    const tree: WorktreeTree = {
      path: join(repo, '.agents', 'worktrees', 'dsh-x'),
      branch: 'dsh-x',
      baseCommit: '6b1f02c0ffee1234',
      repositoryRoot: repo,
    };
    let attempts = 0;
    const { registry, handles } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const { ctx, create } = worktreeCtx({
      create: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error(
            'Could not finish worktree dsh-x at D:\\repo. Any created checkout and branch are retained. '
            + "fatal: cannot lock ref 'refs/heads/dsh-x'",
          );
        }
        return tree;
      },
    });
    const manager = createManagerWithCtx(registry, ctx);
    await manager.changeChatDirectory(repo);
    await manager.setWorktreeMode(true);

    const first = await manager.getOrCreate().then(() => undefined, (err: unknown) => err);
    expect(first).toBeInstanceOf(WorktreeError);
    expect((first as WorktreeError).message).toContain('cannot lock ref');
    // 失败文案要点明起点分支，用户才知道树是从哪儿拉的
    expect((first as WorktreeError).base).toBe('main');

    expect(handles).toHaveLength(1);
    expect(handles[0]!.agent.cancel).toHaveBeenCalled();
    // 会话没进已获取集合，指针也没有落下：重发一次会重新尝试
    expect(manager.size).toBe(0);
    expect(persistedId()).toBeUndefined();
    expect(manager.chatDirectory()).toBe(repo);

    await manager.getOrCreate();
    expect(create).toHaveBeenCalledTimes(2);
    expect(manager.chatDirectory()).toBe(repo);
  });

  it('会话只读：建树被拒，本次不接回会话，只报原因', async () => {
    const repo = makeRepo();
    const { registry, handles } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const { ctx } = worktreeCtx({
      create: async () => {
        throw new Error("EPERM: operation not permitted, mkdir '.agents/worktrees/dsh-x'");
      },
    });
    const manager = createManagerWithCtx(registry, ctx);
    await manager.changeChatDirectory(repo);
    await manager.setWorktreeMode(true);

    const failed = await manager.getOrCreate()
      .then(() => undefined, (err: unknown) => err);

    expect(failed).toBeInstanceOf(WorktreeError);
    expect((failed as WorktreeError).kind).toBe('create');
    expect((failed as WorktreeError).message).toContain('EPERM');
    // 只报原因：不替用户挑权限预设，也不给提权建议
    expect((failed as WorktreeError).message).not.toContain('/permission');
    expect(handles).toHaveLength(1);
    expect(handles[0]!.agent.cancel).toHaveBeenCalled();
    expect(manager.size).toBe(0);
    expect(persistedId()).toBeUndefined();
    expect(manager.chatDirectory()).toBe(repo);
  });

  it('没有 worktrees 服务：就地开会话，不留工作树痕迹', async () => {
    const repo = makeRepo();
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, absentCtx());
    await manager.changeChatDirectory(repo);
    // 服务缺失时 /new 会把 --worktree 当未知参数；这里直接 arm，验证兜底不建、也不提部署差异
    await manager.setWorktreeMode(true);

    const opened = await manager.getOrCreateResult();

    expect(manager.chatDirectory()).toBe(repo);
    expect(opened.worktreeReceipt).toBeUndefined();
    expect(manager.worktreeOf()).toBeUndefined();
  });

  it('从工作树目录开会话：工作目录留在树里，建树基点仍回主仓库', async () => {
    const repo = makeRepo();
    const oldTree = join(repo, '.agents', 'worktrees', 'dsh-old');
    mkdirSync(oldTree, { recursive: true });
    writeFileSync(join(oldTree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'dsh-old')}\n`);
    const tree: WorktreeTree = {
      path: join(repo, '.agents', 'worktrees', 'dsh-new'),
      branch: 'dsh-new',
      baseCommit: 'abc1234',
      repositoryRoot: repo,
    };
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const { ctx, create } = worktreeCtx({ create: async () => materializeTree(tree) });
    const manager = createManagerWithCtx(registry, ctx);
    // /new --dir 原样使用树目录；只有建树基点按主仓库算
    const changed = await manager.changeChatDirectory(oldTree);
    expect(changed.ok && changed.path).toBe(oldTree);
    await manager.setWorktreeMode(true);

    await manager.getOrCreate();

    expect(create).toHaveBeenCalledTimes(1);
    // 新会话在主仓库里开新树，而不是在旧树目录里再建池
    const createdWith = registry.create.mock.calls[0]![0] as unknown as { meta?: { cwd?: string } };
    expect(createdWith.meta?.cwd).toBe(repo);
    expect(manager.chatDirectory()).toBe(repo);
  });

  it('旧 prefs 里的树路径原样读回，不折到主仓库', () => {
    const repo = makeRepo();
    const tree = materializeTree({
      path: join(repo, '.agents', 'worktrees', 'dsh-old'),
      branch: 'dsh-old',
      baseCommit: '6b1f02c0ffee1234',
      repositoryRoot: repo,
    });
    prefsStore().setDirectory(KEY, tree.path);
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const { ctx } = worktreeCtx();
    const manager = createManagerWithCtx(registry, ctx);

    // /new --dir 原样使用树目录：内存与磁盘都保留树路径
    expect(manager.chatDirectory()).toBe(tree.path);
    expect(prefsStore().getDirectory(KEY)).toBe(tree.path);
  });

  it('目录不是 Git 仓库：不创建会话，按建树失败报原因', async () => {
    const plain = join(env.home, 'plain');
    mkdirSync(plain, { recursive: true });
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const { ctx, create } = worktreeCtx();
    const manager = createManagerWithCtx(registry, ctx);
    await manager.changeChatDirectory(plain);
    await manager.setWorktreeMode(true);

    const failed = await manager.getOrCreate()
      .then(() => undefined, (err: unknown) => err);

    expect(failed).toBeInstanceOf(WorktreeError);
    expect((failed as WorktreeError).kind).toBe('create');
    expect(worktreeErrorText(failed as WorktreeError)).toBe('❌ 没能建工作树: 目录不是 Git 仓库');
    expect(create).not.toHaveBeenCalled();
    expect(registry.create).not.toHaveBeenCalled();
    expect(manager.size).toBe(0);
    expect(persistedId()).toBeUndefined();
    expect(manager.chatDirectory()).toBe(plain);
  });

  it('/new 清指针不清开关：下一条消息仍建树，建好才复位', async () => {
    const repo = makeRepo();
    const tree: WorktreeTree = {
      path: join(repo, '.agents', 'worktrees', 'dsh-x'),
      branch: 'dsh-x',
      baseCommit: '6b1f02c0ffee1234',
      repositoryRoot: repo,
    };
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const { ctx, create } = worktreeCtx({ create: async () => materializeTree(tree) });
    const manager = createManagerWithCtx(registry, ctx);
    await manager.changeChatDirectory(repo);
    await manager.setWorktreeMode(true);
    await manager.remove();

    await manager.getOrCreate();

    expect(create).toHaveBeenCalledTimes(1);
    expect(manager.chatDirectory()).toBe(repo);
    expect(manager.pendingWorktreeEnabled()).toBe(false);
  });

  it('建树后意图已消费：/new 清指针后回工作区就地开始', async () => {
    const repo = makeRepo();
    const tree: WorktreeTree = {
      path: join(repo, '.agents', 'worktrees', 'dsh-x'),
      branch: 'dsh-x',
      baseCommit: '6b1f02c0ffee1234',
      repositoryRoot: repo,
    };
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const { ctx, create } = worktreeCtx({ create: async () => tree });
    const manager = createManagerWithCtx(registry, ctx);
    await manager.changeChatDirectory(repo);
    await manager.setWorktreeMode(true);
    await manager.getOrCreate();

    await manager.beginNewSession({ arg: '', worktree: false, team: false });
    await manager.getOrCreate();

    expect(create).toHaveBeenCalledTimes(1);
    expect(manager.chatDirectory()).toBe(repo);
  });

  it('读不到 HEAD：建树失败，本次会话不创建（不降级到主检出）', async () => {
    const repo = makeRepo();
    const tree: WorktreeTree = {
      path: join(repo, '.agents', 'worktrees', 'dsh-x'),
      branch: 'dsh-x',
      baseCommit: '6b1f02c0ffee1234',
      repositoryRoot: repo,
    };
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const { ctx, create } = worktreeCtx({ create: async () => tree, head: null });
    const manager = createManagerWithCtx(registry, ctx);
    await manager.changeChatDirectory(repo);
    await manager.setWorktreeMode(true);

    const failure = await manager.getOrCreate().catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(WorktreeError);
    expect((failure as WorktreeError).kind).toBe('base');
    expect(registry.create).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(persistedId()).toBeUndefined();
    expect(manager.chatDirectory()).toBe(repo);
  });
});

// ── prompt 落点：宿主 busyEnter 决定排队 / 插话 ──

/** 指定 settings.describe 返回值（undefined 表示没有 settings 服务） */
function placementCtx(describe?: () => unknown): Context {
  const base = absentCtx() as unknown as Record<string, unknown>;
  if (describe !== undefined) base.settings = { describe };
  return base as unknown as Context;
}

async function runningRecord(manager: InstanceType<typeof SessionManager>, rawAgent: DshAgent) {
  const record = await manager.getOrCreate();
  rawAgent.status = 'running';
  rawAgent.steer = vi.fn();
  return record;
}

describe('submitPrompt — 落点由宿主 ui-conversation.busyEnter 决定', () => {
  it('空闲会话永远 followup，回 started', async () => {
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, placementCtx(() => ([
      { ns: 'ui-conversation', value: { busyEnter: 'steer' } },
    ])));
    const record = await manager.getOrCreate();
    await manager.getOrCreate();
    const rawAgent = allHandles.at(-1)!.agent;
    rawAgent.steer = vi.fn();

    const submitted = await manager.submitPrompt(record, '  继续  ');

    expect(submitted.placement).toBe('started');
    expect(record.lastPrompt).toBe('继续');
    expect(rawAgent.followup).toHaveBeenCalledTimes(1);
    expect(rawAgent.steer).not.toHaveBeenCalled();
  });

  it('生成中且 busyEnter=queue：followup 排队，回 queued', async () => {
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, placementCtx(() => ([
      { ns: 'ui-conversation', value: { busyEnter: 'queue' } },
    ])));
    await manager.getOrCreate();
    const rawAgent = allHandles.at(-1)!.agent;
    const record = await runningRecord(manager, rawAgent);

    const submitted = await manager.submitPrompt(record, '继续');

    expect(submitted.placement).toBe('queued');
    expect(rawAgent.followup).toHaveBeenCalledTimes(1);
    expect(rawAgent.steer).not.toHaveBeenCalled();
  });

  it('生成中且 busyEnter=steer：agent.steer，回 steered', async () => {
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, placementCtx(() => ([
      { ns: 'ui-conversation', value: { busyEnter: 'steer' } },
    ])));
    await manager.getOrCreate();
    const rawAgent = allHandles.at(-1)!.agent;
    const record = await runningRecord(manager, rawAgent);

    const submitted = await manager.submitPrompt(record, '继续');

    expect(submitted.placement).toBe('steered');
    expect(rawAgent.steer).toHaveBeenCalledTimes(1);
    expect(rawAgent.followup).not.toHaveBeenCalled();
  });

  it('设置服务缺失或读失败：按排队处理，不冒充插话', async () => {
    const { registry: missingRegistry, allHandles: missingHandles } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const missing = createManagerWithCtx(missingRegistry, placementCtx());
    await missing.getOrCreate();
    const missingRawAgent = missingHandles.at(-1)!.agent;
    const missingRecord = await runningRecord(missing, missingRawAgent);
    expect((await missing.submitPrompt(missingRecord, '继续')).placement).toBe('queued');
    expect(missingRawAgent.followup).toHaveBeenCalledTimes(1);

    prefsStore().clearSessionId(KEY);
    const { registry: brokenRegistry, allHandles: brokenHandles } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const broken = createManagerWithCtx(brokenRegistry, placementCtx(() => { throw new Error('EIO'); }));
    await broken.getOrCreate();
    const brokenRawAgent = brokenHandles.at(-1)!.agent;
    const brokenRecord = await runningRecord(broken, brokenRawAgent);
    expect((await broken.submitPrompt(brokenRecord, '继续')).placement).toBe('queued');
    expect(brokenRawAgent.steer).not.toHaveBeenCalled();
  });

  it('认不出的 busyEnter 值按排队处理', async () => {
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, placementCtx(() => ([
      { ns: 'ui-conversation', value: { busyEnter: 'later' } },
    ])));
    await manager.getOrCreate();
    const rawAgent = allHandles.at(-1)!.agent;
    const record = await runningRecord(manager, rawAgent);

    expect((await manager.submitPrompt(record, '继续')).placement).toBe('queued');
    expect(rawAgent.steer).not.toHaveBeenCalled();
  });
});

describe('submitPrompt — @s:短id 换成宿主引用 mention', () => {
  const SID = 'session-abcdef12-3456-7890-abcd-ef1234567890';
  const MENTION = '@[目标](dsh-session:eyJpZCI6IngifQ)';

  /** 在默认替身之上挂一个跨会话引用服务（其余服务照旧现查） */
  function referenceCtx(candidates: unknown): Context {
    const base = absentCtx() as unknown as Record<string, unknown>;
    const original = base.get as (name: string) => unknown;
    base.get = (name: string) => (name === 'sessionReferenceResolver'
      ? { remoteExportCandidates: async () => candidates }
      : original(name));
    return base as unknown as Context;
  }

  it('解析得到就换成 mention，落点不变', async () => {
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, referenceCtx([{ sessionId: SID, mention: MENTION }]));
    const record = await manager.getOrCreate();

    const submitted = await manager.submitPrompt(record, '看看 @s:abcdef12 这个会话');

    expect(submitted.placement).toBe('started');
    expect(record.lastPrompt).toBe(`看看 ${MENTION} 这个会话`);
    expect(allHandles.at(-1)!.agent.followup).toHaveBeenCalledTimes(1);
  });

  it('解析不到就按原文发出去', async () => {
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, referenceCtx([]));
    const record = await manager.getOrCreate();

    await manager.submitPrompt(record, '问 @s:deadbeef 一下');

    expect(record.lastPrompt).toBe('问 @s:deadbeef 一下');
    expect(allHandles.at(-1)!.agent.followup).toHaveBeenCalledTimes(1);
  });

  it('服务缺失：不翻译也不报错', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, absentCtx());
    const record = await manager.getOrCreate();

    await manager.submitPrompt(record, '问 @s:abcdef12 一下');

    expect(record.lastPrompt).toBe('问 @s:abcdef12 一下');
    expect(manager.sessionReferencesAvailable()).toBe(false);
  });

  it('候选查询抛错：按原文发，只记日志', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const base = absentCtx() as unknown as Record<string, unknown>;
    const original = base.get as (name: string) => unknown;
    base.get = (name: string) => (name === 'sessionReferenceResolver'
      ? { remoteExportCandidates: async () => { throw new Error('EIO'); } }
      : original(name));
    const logger = createLogger();
    const manager = createManagerWithCtx(registry, base as unknown as Context, logger);
    const record = await manager.getOrCreate();

    await manager.submitPrompt(record, '问 @s:abcdef12 一下');

    expect(record.lastPrompt).toBe('问 @s:abcdef12 一下');
    expect(allLogText(logger)).toContain('会话引用翻译失败');
  });
});

describe('canMutateQueue / steerQueued — 委托宿主 sessionController.updateQueue', () => {
  function controllerCtx(controller: unknown): Context {
    const base = absentCtx() as unknown as Record<string, unknown>;
    return {
      ...base,
      get: (name: string) => (name === 'sessionController' ? controller : undefined),
    } as unknown as Context;
  }

  it('没有 updateQueue 时不可用', () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, controllerCtx({ list: async () => ({}) }));

    expect(manager.canMutateQueue()).toBe(false);
  });

  it('把 updateQueue 的 accepted 转成 ok，并传会话与消息 id', async () => {
    const updateQueue = vi.fn(async () => ({ accepted: true }));
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, controllerCtx({ updateQueue }));

    expect(manager.canMutateQueue()).toBe(true);
    expect(await manager.steerQueued('session-x', 'msg-1')).toEqual({ ok: true });
    expect(updateQueue).toHaveBeenCalledWith({
      sessionId: 'session-x',
      itemId: 'msg-1',
      action: { kind: 'steer' },
    });
  });

  it('宿主错误码归一成 not-found / steer-unavailable', async () => {
    const failWith = (code: string) => {
      const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
      const manager = createManagerWithCtx(registry, controllerCtx({
        updateQueue: async () => { throw Object.assign(new Error('nope'), { code }); },
      }));
      return manager;
    };

    expect(await failWith('session/queue-item-not-found').steerQueued('s', 'm'))
      .toEqual({ ok: false, reason: 'not-found' });
    expect(await failWith('session/steer-unavailable').steerQueued('s', 'm'))
      .toEqual({ ok: false, reason: 'steer-unavailable' });
    const failed = await failWith('EIO').steerQueued('s', 'm');
    expect(failed).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('删除走同一个 updateQueue，动作是 remove', async () => {
    const updateQueue = vi.fn(async () => ({ accepted: true }));
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, controllerCtx({ updateQueue }));

    expect(await manager.removeQueued('session-x', 'msg-1')).toEqual({ ok: true });
    expect(updateQueue).toHaveBeenCalledWith({
      sessionId: 'session-x',
      itemId: 'msg-1',
      action: { kind: 'remove' },
    });
  });

  it('删除只把 queue-item-not-found 归一成 not-found', async () => {
    const failWith = (code: string) => {
      const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
      const manager = createManagerWithCtx(registry, controllerCtx({
        updateQueue: async () => { throw Object.assign(new Error('nope'), { code }); },
      }));
      return manager;
    };

    expect(await failWith('session/queue-item-not-found').removeQueued('s', 'm'))
      .toEqual({ ok: false, reason: 'not-found' });
    expect(await failWith('session/steer-unavailable').removeQueued('s', 'm'))
      .toMatchObject({ ok: false, reason: 'failed' });
  });
});
// ── /new 的待定开关：显式参数优先，没给就取 pending ──

/** 宿主 agentTeams 替身：setEnabled 记进 agentTeam 投影，teamEnabled 才读得到 */
function teamCtx(options: { failWith?: string } = {}) {
  const enabled = new Set<string>();
  const setEnabled = vi.fn(async (agent: { id: string }, value: boolean) => {
    if (options.failWith !== undefined) throw new Error(options.failWith);
    if (value) enabled.add(agent.id);
    else enabled.delete(agent.id);
  });
  const services = {
    ...hostCtxServices(),
    agentTeams: { setEnabled },
    sessionProjections: {
      getProjections: (session: { id?: string } | undefined, keys?: readonly string[]) => ({
        values: keys?.includes('agentTeam') === true && session?.id !== undefined
          ? { agentTeam: { enabled: enabled.has(session.id) } }
          : {},
      }),
    },
  };
  const ctx = {
    ...services,
    get: (name: string) => (services as Record<string, unknown>)[name],
    on: vi.fn(),
  } as unknown as Context;
  return { ctx, setEnabled };
}

describe('getOrCreate — 新会话取待定开关', () => {
  it('没给 --team 时取 /team 的开关：新会话开团队模式，建好复位', async () => {
    const { ctx, setEnabled } = teamCtx();
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, ctx);
    await manager.setTeamMode(true);

    const record = await manager.getOrCreate();

    expect(setEnabled).toHaveBeenCalledWith(allHandles.at(-1)!.agent, true, undefined);
    expect(manager.teamEnabled()).toBe(true);
    expect(manager.pendingTeamEnabled()).toBe(false);
  });

  it('上一会话的团队模式不带给 /new 之后的新会话', async () => {
    const { ctx, setEnabled } = teamCtx();
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, ctx);
    await manager.setTeamMode(true);
    const first = await manager.getOrCreate();

    await manager.remove();
    const second = await manager.getOrCreate();

    expect(second.sessionId).not.toBe(first.sessionId);
    expect(setEnabled).toHaveBeenCalledTimes(1);
    expect(manager.teamEnabled()).toBe(false);
  });

  it('有当前会话时 /team 切换该会话，不改新会话待定值', async () => {
    const { ctx, setEnabled } = teamCtx();
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, ctx);
    const record = await manager.getOrCreate();
    const rawAgent = allHandles.at(-1)!.agent;
    expect(setEnabled).not.toHaveBeenCalled();

    expect(await manager.setTeamMode(true)).toBeUndefined();
    expect(setEnabled).toHaveBeenLastCalledWith(rawAgent, true, undefined);
    expect(manager.getTeamSettings()).toEqual({ hasSession: true, current: true });
    expect(manager.pendingTeamEnabled()).toBe(false);

    expect(await manager.setTeamMode(false)).toBeUndefined();
    expect(setEnabled).toHaveBeenLastCalledWith(rawAgent, false, undefined);
    expect(manager.getTeamSettings()).toEqual({ hasSession: true, current: false });
    expect(manager.pendingTeamEnabled()).toBe(false);
  });

  it('切换当前会话团队模式失败时返回原因，会话状态与待定值不变', async () => {
    const reason = 'change Team mode from the root Session';
    const { ctx, setEnabled } = teamCtx({ failWith: reason });
    const { registry, allHandles } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, ctx);
    const record = await manager.getOrCreate();
    const rawAgent = allHandles.at(-1)!.agent;

    expect(await manager.setTeamMode(true)).toBe(reason);
    expect(setEnabled).toHaveBeenLastCalledWith(rawAgent, true, undefined);
    expect(manager.getTeamSettings()).toEqual({ hasSession: true, current: false });
    expect(manager.pendingTeamEnabled()).toBe(false);
  });

  it('没给 --dir 时新会话落在待定工作区', async () => {
    const repo = makeRepo();
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManagerWithCtx(registry, worktreeCtx().ctx);
    await manager.changeChatDirectory(repo);

    await manager.getOrCreate();

    const options = registry.create.mock.calls[0]![0];
    expect(options.meta?.cwd).toBe(repo);
  });
});

describe('会话功能总开关', () => {
  it('默认开启并接收全部会话，关闭后不接收任何会话，且重启后保留', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);
    const record = await manager.getOrCreate();

    expect(manager.isSessionFeatureEnabled()).toBe(true);
    expect(manager.acceptsSession(record.sessionId)).toBe(true);
    expect(manager.acceptsSession('session-other')).toBe(true);

    manager.setSessionFeatureEnabled(false);
    expect(manager.isSessionFeatureEnabled()).toBe(false);
    expect(manager.acceptsSession(record.sessionId)).toBe(false);
    expect(manager.acceptsSession('session-other')).toBe(false);

    const restarted = createManager(createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId)).registry);
    expect(restarted.isSessionFeatureEnabled()).toBe(false);
    expect(restarted.acceptsSession('session-other')).toBe(false);

    restarted.setSessionFeatureEnabled(true);
    expect(prefsStore().getSessionFeatureEnabled()).toBe(true);
  });

  it('未获取会话的标题从宿主标题摘要补读，不获取该会话', async () => {
    const base = persistenceCtx(async () => ({ header: {} }));
    const ctx = {
      ...base,
      sessionQuery: {
        listSessions: async () => [],
        readTitleSnapshots: async (ids: readonly string[]) => ids.map((sessionId) => ({
          sessionId,
          status: 'fulfilled',
          value: { title: { title: '后台会话' } },
        })),
      },
    } as unknown as Context;
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManagerWithCtx(registry, ctx);

    expect(await manager.sessionTitle('session-other')).toBe('后台会话');
    expect(manager.findBySessionId('session-other')).toBeUndefined();
  });
});
