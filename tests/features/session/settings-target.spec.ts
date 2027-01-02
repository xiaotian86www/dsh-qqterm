import { describe, it, expect, vi } from 'vitest';
import type { HostPort, HostSelection } from '../../../src/features/host-port.ts';
import type { Logger } from '../../../src/types.ts';
import type { PermissionPresetsLike, SessionRecord } from '../../../src/features/session/types.ts';
import { SessionModelSettings, type ModelSettingsContext } from '../../../src/features/session/session-model-settings.ts';
import { SessionPermissions, type PermissionContext } from '../../../src/features/session/session-permissions.ts';

const SESSION_KEY = 'qqterm:app1:chat';
const EFFORTS = [
  { id: 'low', name: '低' },
  { id: 'high', name: '高' },
];

function logger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
}

interface ModelHarness {
  host: HostPort;
  settings: SessionModelSettings;
  pending: { model?: { provider: string; model: string }; effort?: { value?: string }; preset?: string };
  serialized: string[];
  defaultState: { route: { provider: string; model: string }; selection: HostSelection };
  update: ReturnType<typeof vi.fn>;
  resolve: ReturnType<typeof vi.fn>;
  records: Map<string, SessionRecord>;
  current: () => SessionRecord | undefined;
  select: Map<string, ReturnType<typeof vi.fn>>;
}

function modelHarness(current: SessionRecord | undefined, targets: SessionRecord[] = []): ModelHarness {
  const records = new Map<string, SessionRecord>();
  if (current) records.set(current.sessionId, current);
  for (const record of targets) records.set(record.sessionId, record);
  const selections = new Map<string, HostSelection>();
  const select = new Map<string, ReturnType<typeof vi.fn>>();
  for (const record of records.values()) {
    selections.set(record.agent.id, { provider: 'p', model: 'm', ...(record.sessionId === 's-default' ? { reasoningEffort: 'low' } : {}) });
    select.set(record.sessionId, (record.agent.selectModel as ReturnType<typeof vi.fn>));
  }
  const pending: ModelHarness['pending'] = {};
  const serialized: string[] = [];
  const defaultState: ModelHarness['defaultState'] = {
    route: { provider: 'p', model: 'm' },
    selection: { provider: 'p', model: 'm', reasoningEffort: 'low' },
  };
  const update = vi.fn(async () => {});
  const resolve = vi.fn(async (id: string) => ({ id }));
  const presets = { resolve, list: vi.fn(async () => []), set: vi.fn() };

  const host = {
    resolveDefault: () => ({ ...defaultState.route }),
    defaultSelection: () => ({ ...defaultState.selection }),
    saveDefaultSelection: vi.fn(async (selection: HostSelection) => {
      defaultState.selection = { ...selection };
      defaultState.route = { provider: selection.provider, model: selection.model };
    }),
    hasModel: vi.fn(async () => true),
    reasoningInfo: vi.fn(async () => ({ efforts: EFFORTS, defaultEffort: 'low' })),
    agentPresets: () => presets,
    setDefaultAgentPreset: vi.fn(async (presetId: string) => {
      await update('agent-preset-registry', { selectedDefault: presetId });
    }),
    sessionModelSelection: (agentId: string) => {
      const lastUsed = selections.get(agentId);
      return lastUsed ? { lastUsed } : undefined;
    },
  } as unknown as HostPort;

  const ctx: ModelSettingsContext = {
    sessionKey: () => SESSION_KEY,
    getSessionRecord: (sessionId) => {
      if (sessionId === undefined) return current;
      return records.get(sessionId);
    },
    currentRecord: (key) => (key === SESSION_KEY ? current : undefined),
    serializeSelection: async (sessionId, operation) => {
      serialized.push(sessionId);
      return operation();
    },
    defaultPresetId: () => 'default-preset',
    resolvePersistedPreset: async () => undefined,
  };
  const settings = new SessionModelSettings(host, logger(), () => pending, ctx);
  for (const record of records.values()) {
    const id = record.sessionId;
    const selectionsForAgent = selections;
    (record.agent.selectModel as ReturnType<typeof vi.fn>).mockImplementation((next: HostSelection) => {
      selectionsForAgent.set(record.agent.id, { ...next });
    });
    select.set(id, record.agent.selectModel as ReturnType<typeof vi.fn>);
  }
  return {
    host,
    settings,
    pending,
    serialized,
    defaultState,
    update,
    resolve,
    records,
    current: () => current,
    select,
  };
}

function modelRecord(sessionId: string, agentPreset = 'preset-a'): SessionRecord {
  const agent = {
    id: `agent-${sessionId}`,
    readEvents: vi.fn(async () => []),
    selectModel: vi.fn(),
  };
  return {
    sessionKey: SESSION_KEY,
    sessionId,
    agent,
    agentPreset,
  } as unknown as SessionRecord;
}

describe('SessionModelSettings 显式会话目标', () => {
  it('读模型与思考强度按目标会话，不读当前会话', async () => {
    const current = modelRecord('s-current');
    const target = modelRecord('s-target');
    const h = modelHarness(current, [target]);
    // 让目标会话的选择不同于当前会话
    target.agent.selectModel({ provider: 'p', model: 'target-model', reasoningEffort: 'high' });

    const currentView = h.settings.getModelSettings();
    const targetView = h.settings.getModelSettings('s-target');
    expect(currentView.hasSession).toBe(true);
    expect(currentView.current.model).toBe('m');
    expect(targetView.hasSession).toBe(true);
    expect(targetView.current.model).toBe('target-model');
    expect((await h.settings.getEffortSettings('s-target')).current?.id).toBe('high');
    expect((await h.settings.getEffortSettings()).current?.id).toBe('low');
  });

  it('显式目标换模型只写目标会话，不写待定也不动当前会话', async () => {
    const current = modelRecord('s-current');
    const target = modelRecord('s-target');
    const h = modelHarness(current, [target]);
    target.agent.selectModel({ provider: 'p', model: 'm', reasoningEffort: 'low' });
    h.select.get('s-target')!.mockClear();
    h.select.get('s-current')!.mockClear();

    const outcome = await h.settings.setModelOverride(
      { provider: 'p', model: 'other-model', reasoningEffort: 'low' },
      { sessionId: 's-target' },
    );
    expect(outcome.reason).toBeUndefined();
    expect(h.select.get('s-target')!).toHaveBeenCalledWith({
      provider: 'p',
      model: 'other-model',
      reasoningEffort: 'low',
    });
    expect(h.select.get('s-current')!).not.toHaveBeenCalled();
    expect(h.pending.model).toBeUndefined();
    expect(h.serialized).toEqual(['s-target']);
    expect(h.settings.getModelSettings('s-target').current.model).toBe('other-model');
    expect(h.settings.getModelSettings().current.model).toBe('m');
  });

  it('显式目标换思考强度只写目标会话，不写待定', async () => {
    const target = modelRecord('s-target');
    const h = modelHarness(undefined, [target]);
    target.agent.selectModel({ provider: 'p', model: 'm', reasoningEffort: 'low' });
    h.select.get('s-target')!.mockClear();

    const outcome = await h.settings.selectEffort('high', { sessionId: 's-target' });
    expect(outcome.ok).toBe(true);
    expect(h.select.get('s-target')!).toHaveBeenCalledWith({
      provider: 'p',
      model: 'm',
      reasoningEffort: 'high',
    });
    expect(h.pending.effort).toBeUndefined();
    expect(h.serialized).toEqual(['s-target']);
    expect(outcome.view?.hasSession).toBe(true);
  });

  it('显式目标换模型带 --default 同时写目标会话与部署默认', async () => {
    const current = modelRecord('s-current');
    const target = modelRecord('s-target');
    const h = modelHarness(current, [target]);
    const outcome = await h.settings.setModelOverride(
      { provider: 'p', model: 'other-model' },
      { sessionId: 's-target', writeDefault: true },
    );
    expect(outcome.defaultChanged).toBe(true);
    expect(h.select.get('s-target')!).toHaveBeenCalled();
    expect(h.select.get('s-current')!).not.toHaveBeenCalled();
    expect(h.defaultState.route.model).toBe('other-model');
    expect(h.pending.model).toBeUndefined();
  });

  it('显式目标不存在时换模型与换思考强度都失败且不写待定', async () => {
    const h = modelHarness(undefined);
    const modelOutcome = await h.settings.setModelOverride(
      { provider: 'p', model: 'other-model' },
      { sessionId: 'missing' },
    );
    expect(modelOutcome.reason).toBe('failed');
    expect(modelOutcome.message).toBe('指定会话未连接');
    const effortOutcome = await h.settings.selectEffort('high', { sessionId: 'missing' });
    expect(effortOutcome.ok).toBe(false);
    expect(effortOutcome.reason).toBe('failed');
    expect(effortOutcome.message).toBe('指定会话未连接');
    expect(h.pending.model).toBeUndefined();
    expect(h.pending.effort).toBeUndefined();
    expect(h.serialized).toEqual([]);
  });

  it('preset 显式目标只有 --default 才写默认，不写待定与当前会话', async () => {
    const current = modelRecord('s-current', 'preset-a');
    const target = modelRecord('s-target', 'preset-a');
    const h = modelHarness(current, [target]);

    const refused = await h.settings.setPresetOverride('preset-b', { sessionId: 's-target' });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toBe('session-immutable');
    expect(h.update).not.toHaveBeenCalled();

    const written = await h.settings.setPresetOverride('preset-b', { sessionId: 's-target', writeDefault: true });
    expect(written.ok).toBe(true);
    expect(written.defaultChanged).toBe(true);
    expect(h.update).toHaveBeenCalledWith('agent-preset-registry', { selectedDefault: 'preset-b' });
    expect(h.pending.preset).toBeUndefined();
    expect(h.settings.getPresetSettings('s-target').current).toBe('preset-a');
    expect(h.settings.getPresetSettings().current).toBe('preset-a');

    const missing = await h.settings.setPresetOverride('preset-b', { sessionId: 'missing', writeDefault: true });
    expect(missing.ok).toBe(false);
    expect(missing.message).toBe('指定会话未连接');
  });
});

describe('SessionPermissions 显式会话目标', () => {
  function permissionHarness(current: SessionRecord | undefined, targets: SessionRecord[] = [], pendingValue?: string) {
    const records = new Map<string, SessionRecord>();
    if (current) records.set(current.sessionId, current);
    for (const record of targets) records.set(record.sessionId, record);
    const currentBySession = new Map<string, string>();
    for (const record of records.values()) {
      currentBySession.set(record.sessionId, record.sessionId === 's-target' ? 'read-only' : 'workspace-write');
    }
    const update = vi.fn(async () => {});
    const service = {
      names: ['read-only', 'workspace-write', 'auto'],
      defaultPreset: 'workspace-write',
      current: vi.fn((id: string) => currentBySession.get(id) ?? 'workspace-write'),
      set: vi.fn((id: string, preset: string) => {
        currentBySession.set(id, preset);
      }),
      optionOf: vi.fn((name: string) => ({ value: name, name })),
      catalog: vi.fn(() => ({
        options: [{ value: 'read-only' }, { value: 'workspace-write' }, { value: 'auto' }],
        defaultOptions: [{ value: 'read-only' }, { value: 'workspace-write' }],
        defaultPreset: 'workspace-write',
      })),
    } as unknown as PermissionPresetsLike;
    const pending: { permission?: string } = pendingValue === undefined ? {} : { permission: pendingValue };
    const context: PermissionContext = {
      sessionKey: () => SESSION_KEY,
      currentRecord: (key) => (key === SESSION_KEY ? current : undefined),
      findRecord: (id) => records.get(id),
    };
    const settings = new SessionPermissions({
      permissionPresets: () => service,
      setDefaultPermissionPreset: async (preset: string) => {
        await update('permission', { defaultPreset: preset });
      },
    }, logger(), pending, context);
    return { settings, pending, service, update, currentBySession };
  }

  const record = (sessionId: string): SessionRecord => ({
    sessionKey: SESSION_KEY,
    sessionId,
    agent: { id: `agent-${sessionId}` },
  }) as unknown as SessionRecord;

  it('显式目标读目标会话的权限，不读当前会话与待定权限', () => {
    const current = record('s-current');
    const target = record('s-target');
    const h = permissionHarness(current, [target], 'auto');
    expect(h.settings.getView('s-target')).toMatchObject({ hasSession: true, current: 'read-only', pendingAuto: false });
    expect(h.settings.getView()).toMatchObject({ hasSession: true, current: 'workspace-write', pendingAuto: false });
  });

  it('显式目标不存在时读视图不泄露待定 auto，切换返回指定会话未连接', async () => {
    const h = permissionHarness(undefined, [], 'auto');
    expect(h.settings.getView('missing')).toMatchObject({
      hasSession: false,
      current: 'workspace-write',
      pendingAuto: false,
    });
    expect(h.settings.getPreset('missing')).toBe('workspace-write');
    const outcome = await h.settings.set('read-only', { sessionId: 'missing' });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('failed');
    expect(outcome.message).toBe('指定会话未连接');
    expect(h.service.set).not.toHaveBeenCalled();
    expect(h.pending.permission).toBe('auto');
  });

  it('显式目标写权限只写目标会话，不写待定也不动当前会话', async () => {
    const current = record('s-current');
    const target = record('s-target');
    const h = permissionHarness(current, [target]);
    const outcome = await h.settings.set('auto', { sessionId: 's-target' });
    expect(outcome.ok).toBe(true);
    expect(outcome.sessionOnly).toBe(true);
    expect(outcome.view).toMatchObject({ hasSession: true, current: 'auto', default: 'workspace-write' });
    expect(h.service.set).toHaveBeenCalledWith('s-target', 'auto');
    expect(h.currentBySession.get('s-current')).toBe('workspace-write');
    expect(h.pending.permission).toBeUndefined();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('显式目标 auto 带 --default 被拒绝，且不动目标会话', async () => {
    const target = record('s-target');
    const h = permissionHarness(undefined, [target]);
    const outcome = await h.settings.set('auto', { sessionId: 's-target', writeDefault: true });
    expect(outcome).toMatchObject({ ok: false, reason: 'not-defaultable' });
    expect(h.service.set).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('无目标且无当前会话时仍写待定权限', async () => {
    const h = permissionHarness(undefined);
    const outcome = await h.settings.set('auto');
    expect(outcome.ok).toBe(true);
    expect(outcome.sessionOnly).toBe(true);
    expect(h.pending.permission).toBe('auto');
    expect(h.service.set).not.toHaveBeenCalled();
  });
});
