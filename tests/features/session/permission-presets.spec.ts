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
import type { Logger, ReplyTarget } from '../../../src/types.ts';
import type { DshAgent, DshAgentRegistry, PermissionPresetsLike } from '../../../src/features/session/types.ts';

const env = vi.hoisted(() => ({ home: '' }));

vi.mock('../../../src/features/shared/dirs.ts', () => ({
  get PLUGIN_HOME() { return env.home; },
  resolveAgentCwd: (cwd: string | undefined) => cwd || `${env.home}/workspace`,
}));

const { SessionManager } = await import('../../../src/features/session/session-manager.ts');
const { createHostAdapter } = await import('../../../src/host/adapter.ts');
const { ModelResolver } = await import('../../../src/model/model-resolver.ts');

const APP_ID = 'app1';
const PEER = 'user1';
const REPLY: ReplyTarget = { scope: 'c2c', targetId: PEER };

function fakeAgent(id: string): DshAgent {
  return {
    id,
    ctx: {} as Context,
    status: 'idle',
    session: { id, snapshotEvents: () => [] },
    cancel: vi.fn(),
    followup: vi.fn(),
    whenIdle: vi.fn(async () => {}),
  } as unknown as DshAgent;
}

function createRegistry() {
  const registry = {
    get: vi.fn(() => undefined),
    // 盘上没有这个会话：resume 失败 → 首次创建
    resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => {
      throw Object.assign(new Error(`session "${resumeSessionId}" not found`), { name: 'SessionPersistenceNotFoundError' });
    }),
    create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      agent: fakeAgent(sessionId),
      dispose: vi.fn(async () => {}),
    })),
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
    sessionProjections: { stateOf: () => undefined },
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
    workspaceRegistry: { list: () => [], create: async () => ({ path: '/', attachSession: async () => {} }) },
    agentPresets: { serviceFor: () => undefined },
    compaction: {},
  };
}

function createCtx(
  permissions?: PermissionPresetsLike,
  settings: { update: ReturnType<typeof vi.fn> } = { update: vi.fn(async () => {}) },
): Context {
  return {
    ...hostServices(),
    permissionPresets: permissions,
    settings,
    get: (name: string) => (name === 'permissionPresets' ? permissions : name === 'settings' ? settings : undefined),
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
  const host = createHostAdapter(createCtx(permissions, settings), logger);
  const manager = new SessionManager(host, new ModelResolver(host, logger), registry as unknown as DshAgentRegistry, config, logger);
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
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);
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
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    expect(manager.listPermissionPresets().map((entry) => entry.id)).toEqual(['read-only', 'workspace-write', 'auto']);
    expect(manager.listPermissionPresets()[0]?.name).toBeUndefined();
  });
});

describe('读取当前权限', () => {
  it('没有活跃会话时退回宿主默认预设（下一条消息就按它建会话）', () => {
    const { service } = fakePermissions();
    const manager = createManager(service);
    expect(manager.getPermissionPreset('c2c', PEER)).toBe('workspace-write');
    expect(service.current).not.toHaveBeenCalled();
  });

  it('有活跃会话时读宿主的 current', async () => {
    const { service } = fakePermissions({ current: vi.fn(() => 'auto') });
    const manager = createManager(service);
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    expect(manager.getPermissionPreset('c2c', PEER)).toBe('auto');
    expect(service.current).toHaveBeenCalledOnce();
  });

  it('current() 抛错（投影缺失）时也不空着，退回默认', async () => {
    const { service } = fakePermissions({ current: vi.fn(() => { throw new Error('missing projection'); }) });
    const manager = createManager(service);
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    expect(manager.getPermissionPreset('c2c', PEER)).toBe('workspace-write');
  });

  it('部署默认被写坏（auto 不能当默认）时回正到配置预设，并写回 settings', () => {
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

    expect(manager.getPermissionPreset('c2c', PEER)).toBe('read-only');
    expect(settings.update).toHaveBeenCalledWith('permission', { defaultPreset: 'read-only' });
  });

  it('写坏之前读到过的默认值优先于目录兜底', () => {
    let broken = false;
    const settings = { update: vi.fn(async () => {}) };
    const service = {
      names: ['read-only', 'workspace-write', 'auto'],
      get defaultPreset(): string {
        if (broken) throw new Error('permission: unknown default preset "auto"');
        return 'workspace-write';
      },
      current: vi.fn(() => 'workspace-write'),
      set: vi.fn(),
      catalog: vi.fn(() => ({ options: [], defaultOptions: [{ value: 'read-only' }], defaultPreset: 'read-only' })),
    } as unknown as PermissionPresetsLike;
    const manager = createManager(service, undefined, undefined, settings);

    expect(manager.getPermissionPreset('c2c', PEER)).toBe('workspace-write');
    broken = true;
    expect(manager.getPermissionPreset('c2c', PEER)).toBe('workspace-write');
    expect(settings.update).toHaveBeenCalledWith('permission', { defaultPreset: 'workspace-write' });
  });
});

describe('切换权限', () => {
  it('目标就是当前预设时可重入：不写会话', async () => {
    const { service, set } = fakePermissions({ current: vi.fn(() => 'auto') });
    const manager = createManager(service);
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    const outcome = await manager.setPermissionPreset('c2c', PEER, 'auto');

    // 回执要能说清「只作用于会话」，所以 unchanged 也带 sessionOnly
    expect(outcome).toEqual({ ok: true, preset: 'auto', unchanged: true, sessionOnly: true });
    expect(set).not.toHaveBeenCalled();
  });

  it('无活跃会话且已是默认预设：如实回「已是当前」，不重复写 settings', async () => {
    const { service, set } = fakePermissions(); // defaultPreset = workspace-write
    const settings = { update: vi.fn(async () => {}) };
    const manager = createManager(service, undefined, undefined, settings);

    const outcome = await manager.setPermissionPreset('c2c', PEER, 'workspace-write');

    expect(outcome).toEqual({ ok: true, preset: 'workspace-write', unchanged: true });
    expect(set).not.toHaveBeenCalled();
    expect(settings.update).not.toHaveBeenCalled();
    expect(manager.getSessionRecord('c2c', PEER)).toBeUndefined();
  });

  it('有活跃会话：直接写该会话，不新建', async () => {
    const { service, set } = fakePermissions();
    const settings = { update: vi.fn(async () => {}) };
    const manager = createManager(service, undefined, undefined, settings);
    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    const outcome = await manager.setPermissionPreset('c2c', PEER, 'auto');

    expect(outcome).toEqual({ ok: true, preset: 'auto', sessionOnly: true });
    expect(set).toHaveBeenCalledWith(record.agent.session, 'auto');
    // auto 是会话级选项：写不进部署默认，也不该试着写
    expect(settings.update).not.toHaveBeenCalled();
  });

  it('有活跃会话切能当默认的预设：只写会话，带 --default 才改写部署默认', async () => {
    const { service, set } = fakePermissions();
    const settings = { update: vi.fn(async () => {}) };
    const manager = createManager(service, undefined, undefined, settings);
    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    const outcome = await manager.setPermissionPreset('c2c', PEER, 'read-only');

    expect(outcome).toEqual({ ok: true, preset: 'read-only' });
    expect(set).toHaveBeenCalledWith(record.agent.session, 'read-only');
    expect(settings.update).not.toHaveBeenCalled();

    const withDefault = await manager.setPermissionPreset('c2c', PEER, 'read-only', { writeDefault: true });

    expect(withDefault).toEqual({ ok: true, preset: 'read-only', defaultChanged: true });
    expect(settings.update).toHaveBeenCalledWith('permission', { defaultPreset: 'read-only' });
  });

  it('无活跃会话：只设待定值，带 --default 才写部署默认，不为了切换拉起会话', async () => {
    const { service, set } = fakePermissions();
    const settings = { update: vi.fn(async () => {}) };
    const registry = createRegistry();
    const manager = createManager(service, undefined, registry, settings);

    const pending = await manager.setPermissionPreset('c2c', PEER, 'read-only');

    expect(pending).toEqual({ ok: true, preset: 'read-only' });
    expect(settings.update).not.toHaveBeenCalled();
    expect(manager.getPermissionPreset('c2c', PEER)).toBe('read-only');
    expect(set).not.toHaveBeenCalled();
    expect(manager.getSessionRecord('c2c', PEER)).toBeUndefined();
    expect(registry.create).not.toHaveBeenCalled();

    const outcome = await manager.setPermissionPreset('c2c', PEER, 'read-only', { writeDefault: true });

    expect(outcome).toEqual({ ok: true, preset: 'read-only', defaultChanged: true });
    expect(settings.update).toHaveBeenCalledWith('permission', { defaultPreset: 'read-only' });
  });

  it('无活跃会话切 auto：只记意图，不写部署默认', async () => {
    const { service, set } = fakePermissions();
    const settings = { update: vi.fn(async () => {}) };
    const manager = createManager(service, undefined, undefined, settings);

    const outcome = await manager.setPermissionPreset('c2c', PEER, 'auto');

    expect(outcome).toEqual({ ok: true, preset: 'auto', sessionOnly: true });
    expect(settings.update).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(manager.getSessionRecord('c2c', PEER)).toBeUndefined();
    // 列表与 /status 读到的「当前」就是这个意图
    expect(manager.getPermissionPreset('c2c', PEER)).toBe('auto');
  });

  it('记下 auto 后新建的会话用上它（赶在首条消息之前）', async () => {
    const { service, set } = fakePermissions();
    const manager = createManager(service);
    await manager.setPermissionPreset('c2c', PEER, 'auto');

    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    expect(set).toHaveBeenCalledWith(record.agent.session, 'auto');
  });

  it('auto 意图只用一次：清指针后新会话回到宿主默认', async () => {
    const { service, set } = fakePermissions();
    const manager = createManager(service);
    await manager.setPermissionPreset('c2c', PEER, 'auto');
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    await manager.resetCurrentSession();
    set.mockClear();
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    expect(set).not.toHaveBeenCalled();
  });

  it('记下 auto 后又选了别的预设：待定值被覆盖，不改部署默认', async () => {
    const { service, set } = fakePermissions();
    const settings = { update: vi.fn(async () => {}) };
    const manager = createManager(service, undefined, undefined, settings);
    await manager.setPermissionPreset('c2c', PEER, 'auto');

    await manager.setPermissionPreset('c2c', PEER, 'read-only');
    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    expect(settings.update).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith(record.agent.session, 'read-only');
  });

  it('未知预设：拒绝且不写会话、不建会话', async () => {
    const { service, set } = fakePermissions();
    const manager = createManager(service);

    const outcome = await manager.setPermissionPreset('c2c', PEER, 'nope');

    expect(outcome).toEqual({ ok: false, reason: 'unknown-preset' });
    expect(set).not.toHaveBeenCalled();
    expect(manager.getSessionRecord('c2c', PEER)).toBeUndefined();
  });

  it('auto 准入失败（集成下线）时原样报错', async () => {
    const { service } = fakePermissions({
      set: vi.fn(() => { throw new Error('auto-review: integration is closing'); }),
    });
    const manager = createManager(service);
    await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    const outcome = await manager.setPermissionPreset('c2c', PEER, 'auto');

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('failed');
    expect(outcome.message).toContain('integration is closing');
  });
});
