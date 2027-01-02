/**
 * SessionManager 的权限预设读写（/permission 的服务端部分）
 *
 * 宿主 permission-presets 服务用替身：只验证「读当前值 / 列目录 / 写切换」这条
 * 链路，以及没有服务、未知预设、写入抛错时的降级文案。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { Logger } from '../../../src/types.ts';
import type { PermissionPresetsLike } from '../../../src/features/session/types.ts';

interface DshAgent {
  id: string;
  ctx: Context;
  status: 'idle' | 'running';
  session: { id: string; readEvents(): Promise<readonly unknown[]> };
  cancel: ReturnType<typeof vi.fn>;
  followup: ReturnType<typeof vi.fn>;
  whenIdle: ReturnType<typeof vi.fn>;
}

const env = vi.hoisted(() => ({ home: '' }));

const { SessionManager } = await import('../../../src/features/session/session-manager.ts');
const { createHostAdapter } = await import('../../../src/host/adapter.ts');
const { SessionPrefsStore } = await import('../../../src/persistence/session-prefs-store.ts');

const APP_ID = 'app1';

function fakeAgent(id: string): DshAgent {
  return {
    id,
    ctx: {} as Context,
    status: 'idle',
    session: { id, readEvents: async () => [] },
    cancel: vi.fn(),
    followup: vi.fn(),
    whenIdle: vi.fn(async () => {}),
  } as unknown as DshAgent;
}

function createRegistry() {
  const live = new Map<string, DshAgent>();
  const registry = {
    get: vi.fn((id: string) => live.get(id)),
    list: vi.fn(() => [...new Set(live.values())]),
    // 盘上没有这个会话：resume 失败 → 首次创建
    resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => {
      throw Object.assign(new Error(`session "${resumeSessionId}" not found`), { name: 'SessionPersistenceNotFoundError' });
    }),
    create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
      const agent = fakeAgent(sessionId);
      live.set(sessionId, agent);
      return { agent, dispose: vi.fn(async () => {}) };
    }),
  };
  return registry;
}

function fakePermissions(overrides: Partial<Record<keyof PermissionPresetsLike, unknown>> = {}) {
  const set = vi.fn();
  const service = {
    names: ['read-only', 'workspace-write', 'auto'],
    defaultPreset: 'workspace-write',
    current: vi.fn(() => 'workspace-write'),
    optionOf: vi.fn((name: string) => ({ value: name, name: `name-${name}` })),
    // 宿主的目录投影：auto 进 options（会话里能选），不进 defaultOptions（不能当默认）
    catalog: vi.fn(() => ({
      options: [{ value: 'read-only' }, { value: 'workspace-write' }, { value: 'auto' }],
      defaultOptions: [{ value: 'read-only' }, { value: 'workspace-write' }],
      defaultPreset: 'workspace-write',
    })),
    set,
    ...overrides,
  } as unknown as PermissionPresetsLike;
  return { service, set };
}

function createLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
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
    compaction: {},
  };
}

function createCtx(
  permissions?: PermissionPresetsLike,
  settings: { update: ReturnType<typeof vi.fn> } = { update: vi.fn(async () => {}) },
  agents?: unknown,
): Context {
  const host = hostServices();
  const registry = agents as ReturnType<typeof createRegistry> | undefined;
  const sessionController = {
    ...host.sessionController,
    resolveAgent: async (sessionId: string) => {
      const live = registry?.get(sessionId) ?? registry?.list().find((agent) => agent.id === sessionId);
      if (live !== undefined) return { agent: live };
      try {
        const handle = await registry?.resume({ resumeSessionId: sessionId });
        return handle === undefined
          ? { error: { code: 'session/not-found', message: `session "${sessionId}" not found` } }
          : { agent: handle.agent };
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        return {
          error: {
            code: name === 'SessionPersistenceNotFoundError' ? 'session/not-found' : 'session/failed',
            message: (err as Error).message,
          },
        };
      }
    },
    create: async (options: { cwd?: string; sessionId?: string; agentPreset?: string }) => {
      const handle = await registry!.create({
        sessionId: options.sessionId ?? `session-${Date.now()}`,
        meta: { cwd: options.cwd },
      });
      return { sessionId: handle.agent.id, ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }) };
    },
    cancel: async ({ sessionId }: { sessionId: string }) => {
      registry?.get(sessionId)?.cancel({ kind: 'user' });
    },
  };
  return {
    ...host,
    sessionController,
    permissionPresets: permissions,
    settings,
    agents,
    get: (name: string) => (name === 'workspaceRegistry' ? host.workspaceRegistry : name === 'permissionPresets' ? permissions : name === 'settings' ? settings : name === 'agents' ? agents : name === 'sessionController' ? sessionController : undefined),
    on: vi.fn(),
  } as unknown as Context;
}

const managers: Array<InstanceType<typeof SessionManager>> = [];

function createManager(
  permissions?: PermissionPresetsLike,
  logger: Logger = createLogger(),
  registry = createRegistry(),
  settings: { update: ReturnType<typeof vi.fn> } = { update: vi.fn(async () => {}) },
) {
  const config = ConfigSchema({
    appId: APP_ID,
    appSecret: 'secret',
    provider: 'p',
    model: 'm',
  } as QQTermConfig);
  const host = createHostAdapter(createCtx(permissions, settings, registry), logger);
  const prefs = new SessionPrefsStore({ path: `${env.home}/model-prefs.json` });
  const manager = new SessionManager(host, config, logger, prefs, `${env.home}/workspace`);
  managers.push(manager);
  return manager;
}

beforeEach(() => {
  env.home = mkdtempSync(join(tmpdir(), 'qqterm-permission-'));
  mkdirSync(join(env.home, 'workspace'), { recursive: true });
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.disposeAll()));
  rmSync(env.home, { recursive: true, force: true });
});

describe('权限预设目录', () => {
  it('有会话时按宿主 names 顺序列出，名称取自 optionOf', async () => {
    const { service } = fakePermissions();
    const manager = createManager(service);
    await manager.getOrCreate();
    expect(manager.listPermissionPresets()).toEqual([
      { id: 'read-only', name: 'name-read-only' },
      { id: 'workspace-write', name: 'name-workspace-write' },
      { id: 'auto', name: 'name-auto' },
    ]);
  });

  it('没有会话时也列全宿主的 names（auto 留着，切它只记意图）', () => {
    const { service } = fakePermissions();
    const manager = createManager(service);
    expect(manager.listPermissionPresets().map((entry) => entry.id)).toEqual(['read-only', 'workspace-write', 'auto']);
  });

  it('宿主没有 optionOf 时只给 id', async () => {
    const { service } = fakePermissions({ optionOf: undefined });
    const manager = createManager(service);
    await manager.getOrCreate();
    expect(manager.listPermissionPresets().map((entry) => entry.id)).toEqual(['read-only', 'workspace-write', 'auto']);
    expect(manager.listPermissionPresets()[0]?.name).toBeUndefined();
  });
});

describe('读取当前权限', () => {
  it('没有活跃会话时退回宿主默认预设（下一条消息就按它建会话）', () => {
    const { service } = fakePermissions();
    const manager = createManager(service);
    expect(manager.getPermissionPreset()).toBe('workspace-write');
    expect(service.current).not.toHaveBeenCalled();
  });

  it('有活跃会话时读宿主的 current', async () => {
    const { service } = fakePermissions({ current: vi.fn(() => 'auto') });
    const manager = createManager(service);
    await manager.getOrCreate();

    expect(manager.getPermissionPreset()).toBe('auto');
    expect(service.current).toHaveBeenCalledOnce();
  });

  it('current() 抛错（投影缺失）时也不空着，退回默认', async () => {
    const { service } = fakePermissions({ current: vi.fn(() => { throw new Error('missing projection'); }) });
    const manager = createManager(service);
    await manager.getOrCreate();

    expect(manager.getPermissionPreset()).toBe('workspace-write');
  });

  it('部署默认被写坏（auto 不能当默认）时只读回退到配置预设，不在读时写回', () => {
    const settings = { update: vi.fn(async () => {}) };
    const service = {
      names: ['read-only', 'workspace-write', 'auto'],
      get defaultPreset(): string {
        throw new Error('permission: unknown default preset "auto"');
      },
      current: vi.fn(() => 'workspace-write'),
      optionOf: vi.fn((name: string) => ({ value: name, name: `name-${name}` })),
      set: vi.fn(),
      catalog: vi.fn(() => ({
        options: [],
        defaultOptions: [{ value: 'read-only' }, { value: 'workspace-write' }],
        defaultPreset: 'read-only',
      })),
    } as unknown as PermissionPresetsLike;
    const manager = createManager(service, undefined, undefined, settings);

    expect(manager.getPermissionPreset()).toBe('read-only');
    expect(settings.update).not.toHaveBeenCalled();
  });

  it('宿主默认预设写坏时新建会话前回正配置，不阻塞新会话', async () => {
    const settings = { update: vi.fn(async () => {}) };
    const service = {
      names: ['read-only', 'workspace-write', 'auto'],
      get defaultPreset(): string {
        throw new Error('permission: unknown default preset "auto"');
      },
      current: vi.fn(() => 'workspace-write'),
      optionOf: vi.fn(),
      set: vi.fn(),
      catalog: vi.fn(() => ({ options: [], defaultOptions: [{ value: 'read-only' }], defaultPreset: 'read-only' })),
    } as unknown as PermissionPresetsLike;
    const manager = createManager(service, undefined, undefined, settings);

    await manager.getOrCreate();

    expect(settings.update).toHaveBeenCalledWith('permission', { defaultPreset: 'read-only' });
  });
});

describe('切换权限', () => {
  it('目标就是当前预设时可重入：不写会话', async () => {
    const { service, set } = fakePermissions({ current: vi.fn(() => 'auto') });
    const manager = createManager(service);
    await manager.getOrCreate();

    const outcome = await manager.setPermissionPreset('auto');

    // 回执要能说清「只作用于会话」，所以 unchanged 也带 sessionOnly
    expect(outcome).toMatchObject({ ok: true, preset: 'auto', unchanged: true, sessionOnly: true });
    expect(set).not.toHaveBeenCalled();
  });

  it('无活跃会话且已是默认预设：如实回「已是当前」，不重复写 settings', async () => {
    const { service, set } = fakePermissions(); // defaultPreset = workspace-write
    const settings = { update: vi.fn(async () => {}) };
    const manager = createManager(service, undefined, undefined, settings);

    const outcome = await manager.setPermissionPreset('workspace-write');

    expect(outcome).toMatchObject({ ok: true, preset: 'workspace-write', unchanged: true });
    expect(set).not.toHaveBeenCalled();
    expect(settings.update).not.toHaveBeenCalled();
    expect(manager.getSessionRecord()).toBeUndefined();
  });

  it('有活跃会话：直接写该会话，不新建', async () => {
    const { service, set } = fakePermissions();
    const settings = { update: vi.fn(async () => {}) };
    const manager = createManager(service, undefined, undefined, settings);
    const record = await manager.getOrCreate();

    const outcome = await manager.setPermissionPreset('auto');

    expect(outcome).toMatchObject({ ok: true, preset: 'auto', sessionOnly: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ id: expect.stringMatching(/^session-/) }), 'auto');
    // auto 是会话级选项：写不进部署默认，也不该试着写
    expect(settings.update).not.toHaveBeenCalled();
  });

  it('有活跃会话切能当默认的预设：只写会话，带 --default 才改写部署默认', async () => {
    const { service, set } = fakePermissions();
    const settings = { update: vi.fn(async () => {}) };
    const manager = createManager(service, undefined, undefined, settings);
    const record = await manager.getOrCreate();

    const outcome = await manager.setPermissionPreset('read-only');

    expect(outcome).toMatchObject({ ok: true, preset: 'read-only' });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ id: expect.stringMatching(/^session-/) }), 'read-only');
    expect(settings.update).not.toHaveBeenCalled();

    const withDefault = await manager.setPermissionPreset('read-only', { writeDefault: true });

    expect(withDefault).toMatchObject({ ok: true, preset: 'read-only', defaultChanged: true });
    expect(settings.update).toHaveBeenCalledWith('permission', { defaultPreset: 'read-only' });
  });

  it('无活跃会话：只设待定值，带 --default 才写部署默认，不为了切换拉起会话', async () => {
    const { service, set } = fakePermissions();
    const settings = { update: vi.fn(async () => {}) };
    const registry = createRegistry();
    const manager = createManager(service, undefined, registry, settings);

    const pending = await manager.setPermissionPreset('read-only');

    expect(pending).toMatchObject({ ok: true, preset: 'read-only' });
    expect(settings.update).not.toHaveBeenCalled();
    expect(manager.getPermissionPreset()).toBe('read-only');
    expect(set).not.toHaveBeenCalled();
    expect(manager.getSessionRecord()).toBeUndefined();
    expect(registry.create).not.toHaveBeenCalled();

    const outcome = await manager.setPermissionPreset('read-only', { writeDefault: true });

    expect(outcome).toMatchObject({ ok: true, preset: 'read-only', defaultChanged: true });
    expect(settings.update).toHaveBeenCalledWith('permission', { defaultPreset: 'read-only' });
  });

  it('无活跃会话切 auto：只记意图，不写部署默认', async () => {
    const { service, set } = fakePermissions();
    const settings = { update: vi.fn(async () => {}) };
    const manager = createManager(service, undefined, undefined, settings);

    const outcome = await manager.setPermissionPreset('auto');

    expect(outcome).toMatchObject({ ok: true, preset: 'auto', sessionOnly: true });
    expect(settings.update).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(manager.getSessionRecord()).toBeUndefined();
    // 列表与 /status 读到的「当前」就是这个意图
    expect(manager.getPermissionPreset()).toBe('auto');
  });

  it('记下 auto 后新建的会话用上它（赶在首条消息之前）', async () => {
    const { service, set } = fakePermissions();
    const manager = createManager(service);
    await manager.setPermissionPreset('auto');

    const record = await manager.getOrCreate();

    expect(set).toHaveBeenCalledWith(expect.objectContaining({ id: expect.stringMatching(/^session-/) }), 'auto');
  });

  it('auto 意图只用一次：清指针后新会话回到宿主默认', async () => {
    const { service, set } = fakePermissions();
    const manager = createManager(service);
    await manager.setPermissionPreset('auto');
    await manager.getOrCreate();

    await manager.beginNewSession({ arg: '', worktree: false, team: false });
    set.mockClear();
    await manager.getOrCreate();

    expect(set).not.toHaveBeenCalled();
  });

  it('记下 auto 后又选了别的预设：待定值被覆盖，不改部署默认', async () => {
    const { service, set } = fakePermissions();
    const settings = { update: vi.fn(async () => {}) };
    const manager = createManager(service, undefined, undefined, settings);
    await manager.setPermissionPreset('auto');

    await manager.setPermissionPreset('read-only');
    const record = await manager.getOrCreate();

    expect(settings.update).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ id: expect.stringMatching(/^session-/) }), 'read-only');
  });

  it('未知预设：拒绝且不写会话、不建会话', async () => {
    const { service, set } = fakePermissions();
    const manager = createManager(service);

    const outcome = await manager.setPermissionPreset('nope');

    expect(outcome).toEqual({ ok: false, reason: 'unknown-preset' });
    expect(set).not.toHaveBeenCalled();
    expect(manager.getSessionRecord()).toBeUndefined();
  });

  it('auto 准入失败（集成下线）时原样报错', async () => {
    const { service } = fakePermissions({
      set: vi.fn(() => { throw new Error('auto-review: integration is closing'); }),
    });
    const manager = createManager(service);
    await manager.getOrCreate();

    const outcome = await manager.setPermissionPreset('auto');

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('failed');
    expect(outcome.message).toContain('integration is closing');
  });
});
