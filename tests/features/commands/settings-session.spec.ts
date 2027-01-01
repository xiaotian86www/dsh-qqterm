import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { ModelRoute } from '../../../src/features/model-port.ts';
import type { SessionManager } from '../../../src/features/session/index.ts';
import type { SessionRecord } from '../../../src/features/session/types.ts';
import type { Logger } from '../../../src/types.ts';
import { modelCommand } from '../../../src/features/commands/model.ts';
import { reasoningCommand } from '../../../src/features/commands/reasoning.ts';
import { permissionCommand } from '../../../src/features/commands/permission.ts';
import { presetCommand } from '../../../src/features/commands/preset.ts';
import { splitSettingsInput } from '../../../src/features/commands/settings-session.ts';

const { openTargetSessionMock } = vi.hoisted(() => ({ openTargetSessionMock: vi.fn() }));

vi.mock('../../../src/features/commands/sessions.ts', () => ({
  openTargetSession: openTargetSessionMock,
}));

const state = { sent: [] as string[] };
const sendText = async (content: string, _ttlMs?: number): Promise<void> => {
  state.sent.push(content);
};
const config = ConfigSchema({
  appId: 'app',
  appSecret: 'secret',
  access: { owner: 'owner' },
} as QQTermConfig);
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const TARGET_RECORD = {
  sessionKey: 'qqterm:app:chat',
  sessionId: 'session-target',
  agent: { id: 'agent-target' },
  agentPreset: 'preset-a',
} as unknown as SessionRecord;

const PERMISSION_ENTRIES = [
  { id: 'read-only', name: '仅可查看' },
  { id: 'workspace-write', name: '工作区内修改' },
  { id: 'auto', name: '自动审查' },
];

const PRESET_ENTRIES = [
  { id: 'preset-a', name: 'A' },
  { id: 'preset-b', name: 'B' },
];

function makeModelManager(overrides: {
  outcome?: Record<string, unknown>;
  targetModel?: string;
  defaultModel?: string;
} = {}) {
  const targetModel = overrides.targetModel ?? 'target-model';
  const defaultModel = overrides.defaultModel ?? 'default-model';
  const modelFor = (sessionId?: string): ModelRoute =>
    sessionId === 'session-target'
      ? { provider: 'p', model: targetModel }
      : { provider: 'p', model: 'current-model' };
  return {
    listAvailableModels: vi.fn(async () => [
      { provider: 'p', id: 'target-model', name: 'Target' },
      { provider: 'q', id: 'other-model', name: 'Other' },
    ]),
    getModelSettings: vi.fn((sessionId?: string) => ({
      hasSession: sessionId === 'session-target',
      current: modelFor(sessionId),
      default: { provider: 'p', model: defaultModel },
    })),
    getEffortSettings: vi.fn(async (sessionId?: string) => ({
      hasSession: sessionId === 'session-target',
      options: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }],
      current: sessionId === 'session-target' ? { id: 'high', name: '高' } : { id: 'low', name: '低' },
      currentDefaulted: false,
      default: { id: 'low', name: '低' },
      defaultDefaulted: true,
    })),
    setModelOverride: vi.fn(async (route: ModelRoute) => ({
      ...route,
      ...(overrides.outcome ?? {
        view: {
          hasSession: true,
          current: route,
          default: { provider: 'p', model: defaultModel },
        },
      }),
    })),
  } as unknown as SessionManager;
}

function makeReasoningManager(outcome?: Record<string, unknown>) {
  return {
    getEffortSettings: vi.fn(async (sessionId?: string) => ({
      hasSession: sessionId === 'session-target',
      options: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }],
      current: sessionId === 'session-target' ? { id: 'high', name: '高' } : { id: 'low', name: '低' },
      currentDefaulted: false,
      default: { id: 'low', name: '低' },
      defaultDefaulted: true,
    })),
    selectEffort: vi.fn(async (effort: string | undefined) => (outcome ?? {
      ok: true,
      effort: effort ?? 'low',
      view: {
        hasSession: true,
        options: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }],
        ...(effort !== undefined ? { current: { id: effort, name: effort === 'high' ? '高' : '低' } } : {}),
        currentDefaulted: effort === undefined,
        default: { id: 'low', name: '低' },
        defaultDefaulted: true,
      },
    })),
  } as unknown as SessionManager;
}

function makePermissionManager(outcome?: Record<string, unknown>) {
  return {
    listPermissionPresets: vi.fn(() => PERMISSION_ENTRIES),
    getPermissionSettings: vi.fn((sessionId?: string) => ({
      hasSession: sessionId === 'session-target',
      current: sessionId === 'session-target' ? 'read-only' : 'workspace-write',
      pendingAuto: false,
      default: 'workspace-write',
    })),
    setPermissionPreset: vi.fn(async (preset: string) => (outcome ?? {
      ok: true,
      preset,
      view: {
        hasSession: true,
        current: preset,
        pendingAuto: false,
        default: 'workspace-write',
      },
    })),
  } as unknown as SessionManager;
}

function makePresetManager(settings?: { hasSession?: boolean; current?: string; default?: string }, outcome?: Record<string, unknown>) {
  return {
    presetsAvailable: vi.fn(() => true),
    listPresets: vi.fn(async () => PRESET_ENTRIES),
    getPresetSettings: vi.fn((sessionId?: string) => ({
      hasSession: sessionId === 'session-target',
      current: settings?.current ?? 'preset-a',
      default: settings?.default ?? 'preset-a',
    })),
    setPresetOverride: vi.fn(async () => outcome ?? {
      ok: true,
      presetId: 'preset-b',
      defaultChanged: true,
    }),
  } as unknown as SessionManager;
}

function makeCtx(raw: string): CommandContext {
  return { name: '', raw, text: raw };
}

async function runModel(manager: SessionManager, raw: string): Promise<string> {
  state.sent = [];
  const result = await modelCommand({ manager, config, logger, sendText }).handler(makeCtx(raw));
  return typeof result === 'string' ? result : state.sent.at(-1) ?? '';
}

async function runReasoning(manager: SessionManager, raw: string): Promise<string> {
  state.sent = [];
  const result = await reasoningCommand({ manager, config, logger, sendText }).handler(makeCtx(raw));
  return typeof result === 'string' ? result : state.sent.at(-1) ?? '';
}

async function runPermission(manager: SessionManager, raw: string): Promise<string> {
  state.sent = [];
  const result = await permissionCommand({ manager, config, logger, sendText }).handler(makeCtx(raw));
  return typeof result === 'string' ? result : state.sent.at(-1) ?? '';
}

async function runPreset(manager: SessionManager, raw: string): Promise<string> {
  state.sent = [];
  const result = await presetCommand({ manager, config, logger, sendText }).handler(makeCtx(raw));
  return typeof result === 'string' ? result : state.sent.at(-1) ?? '';
}

beforeEach(() => {
  state.sent = [];
  openTargetSessionMock.mockReset();
  openTargetSessionMock.mockResolvedValue({ ok: true, record: TARGET_RECORD });
});

describe('splitSettingsInput', () => {
  it('只认开头的 s:<会话>，其余原样交给命令参数', () => {
    expect(splitSettingsInput('s:abcd p/other --default')).toEqual({
      rest: 'p/other --default',
      target: 's:abcd',
      prefix: 's:abcd ',
    });
    expect(splitSettingsInput('p/other')).toEqual({ rest: 'p/other', prefix: '' });
    expect(splitSettingsInput('')).toEqual({ rest: '', prefix: '' });
  });
});

describe('/model 显式会话', () => {
  it('查看指定会话时接回目标并按目标会话读模型与链接', async () => {
    const manager = makeModelManager();
    const text = await runModel(manager, 's:abcd');
    expect(openTargetSessionMock).toHaveBeenCalledWith(manager, 's:abcd', '读取模型配置');
    expect((manager.getModelSettings as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('session-target');
    expect((manager.getEffortSettings as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('session-target');
    expect(text).toContain('**当前模型**: Target · p');
    expect(text).toContain('text="/model s:abcd q/other-model"');
    expect(text).toContain('手动指定: `/model s:abcd provider/model`');
  });

  it('修改指定会话时把 sessionId 与 --default 一起传给设置层，默认链接也带会话', async () => {
    const manager = makeModelManager();
    const text = await runModel(manager, 's:abcd p/other-model');
    expect(openTargetSessionMock).toHaveBeenCalledWith(manager, 's:abcd', '修改模型');
    expect((manager.setModelOverride as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { provider: 'p', model: 'other-model' },
      { writeDefault: false, sessionId: 'session-target' },
    );
    expect(text).toContain('✅ 模型已设置: p/other-model');
    expect(text).toContain('text="/model s:abcd p/other-model --default"');
  });

  it('指定会话带 --default 时同时写默认值', async () => {
    const manager = makeModelManager();
    await runModel(manager, 's:abcd p/other-model --default');
    expect((manager.setModelOverride as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { provider: 'p', model: 'other-model' },
      { writeDefault: true, sessionId: 'session-target' },
    );
  });

  it('没有会话目标时不接回会话，也不给写选项加 sessionId', async () => {
    const manager = makeModelManager();
    await runModel(manager, 'p/other-model');
    expect(openTargetSessionMock).not.toHaveBeenCalled();
    expect((manager.setModelOverride as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { provider: 'p', model: 'other-model' },
      { writeDefault: false },
    );
  });
});

describe('/reasoning 显式会话', () => {
  it('查看指定会话时按目标读取强度与链接', async () => {
    const manager = makeReasoningManager();
    const text = await runReasoning(manager, 's:abcd');
    expect(openTargetSessionMock).toHaveBeenCalledWith(manager, 's:abcd', '读取思考强度');
    expect((manager.getEffortSettings as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('session-target');
    expect(text).toContain('**当前**: 高 (high)');
    expect(text).toContain('text="/reasoning s:abcd high"');
    expect(text).toContain('text="/reasoning s:abcd default"');
  });

  it('修改指定会话时传 sessionId，默认链接带会话', async () => {
    const manager = makeReasoningManager();
    const text = await runReasoning(manager, 's:abcd high');
    expect(openTargetSessionMock).toHaveBeenCalledWith(manager, 's:abcd', '修改思考强度');
    expect((manager.selectEffort as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      'high',
      { writeDefault: false, sessionId: 'session-target' },
    );
    expect(text).toContain('✅ 思考强度已设置: 高 (high)');
    expect(text).toContain('text="/reasoning s:abcd high --default"');
  });

  it('指定会话带 --default 时同时写默认值', async () => {
    const manager = makeReasoningManager();
    await runReasoning(manager, 's:abcd high --default');
    expect((manager.selectEffort as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      'high',
      { writeDefault: true, sessionId: 'session-target' },
    );
  });
});

describe('/permission 显式会话', () => {
  it('查看指定会话时按目标读取权限与链接', async () => {
    const manager = makePermissionManager();
    const text = await runPermission(manager, 's:abcd');
    expect(openTargetSessionMock).toHaveBeenCalledWith(manager, 's:abcd', '读取权限预设');
    expect((manager.getPermissionSettings as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('session-target');
    expect(text).toContain('**当前**: 仅可查看 (read-only)');
    expect(text).toContain('text="/permission s:abcd workspace-write"');
  });

  it('指定会话切 auto 只写该会话，并说明仅对当前会话有效', async () => {
    const manager = makePermissionManager({
      ok: true,
      preset: 'auto',
      sessionOnly: true,
      view: { hasSession: true, current: 'auto', pendingAuto: false, default: 'workspace-write' },
    });
    const text = await runPermission(manager, 's:abcd auto');
    expect(openTargetSessionMock).toHaveBeenCalledWith(manager, 's:abcd', '修改权限预设');
    expect((manager.setPermissionPreset as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      'auto',
      { writeDefault: false, sessionId: 'session-target' },
    );
    expect(text).toContain('✅ 权限已设置: 自动审查 (auto)');
    expect(text).toContain('> 💡 仅对当前会话有效，不改默认权限预设');
    expect(text).not.toContain('--default');
  });

  it('指定会话切换普通预设时默认链接带会话', async () => {
    const manager = makePermissionManager();
    const text = await runPermission(manager, 's:abcd read-only');
    expect((manager.setPermissionPreset as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      'read-only',
      { writeDefault: false, sessionId: 'session-target' },
    );
    expect(text).toContain('text="/permission s:abcd read-only --default"');
  });
});

describe('/preset 显式会话', () => {
  it('查看指定会话时按目标读取 preset 与链接', async () => {
    const manager = makePresetManager({ current: 'preset-a', default: 'preset-b' });
    const text = await runPreset(manager, 's:abcd');
    expect(openTargetSessionMock).toHaveBeenCalledWith(manager, 's:abcd', '读取 preset');
    expect((manager.getPresetSettings as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('session-target');
    expect(text).toContain('**当前**: preset-a');
    expect(text).toContain('text="/preset s:abcd preset-b"');
  });

  it('指定会话不带 --default 不能改当前 preset，保留带会话的默认链接', async () => {
    const manager = makePresetManager(undefined, { ok: false, reason: 'session-immutable' });
    const text = await runPreset(manager, 's:abcd preset-b');
    expect((manager.setPresetOverride as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      'preset-b',
      { writeDefault: false, sessionId: 'session-target' },
    );
    expect(text).toContain('❌ preset 不能修改当前会话，只支持默认值');
    expect(text).toContain('text="/preset s:abcd preset-b --default"');
  });

  it('指定会话带 --default 时写入默认 preset 并传 sessionId', async () => {
    const manager = makePresetManager({ current: 'preset-a', default: 'preset-b' }, {
      ok: true,
      presetId: 'preset-b',
      defaultChanged: true,
    });
    const text = await runPreset(manager, 's:abcd preset-b --default');
    expect((manager.setPresetOverride as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      'preset-b',
      { writeDefault: true, sessionId: 'session-target' },
    );
    expect(text).toContain('✅ 默认 preset 已切换: preset-b');
  });
});

describe('显式会话接不回时四个命令都直接失败', () => {
  const failed = { ok: false, text: '❌ 修改模型失败: 会话已归档' };

  it('返回接回失败的文案，不继续读写', async () => {
    openTargetSessionMock.mockResolvedValue(failed);

    const model = makeModelManager();
    expect(await runModel(model, 's:abcd p/other-model')).toBe(failed.text);
    expect((model.setModelOverride as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(openTargetSessionMock).toHaveBeenLastCalledWith(model, 's:abcd', '修改模型');

    const reasoning = makeReasoningManager();
    expect(await runReasoning(reasoning, 's:abcd high')).toBe(failed.text);
    expect((reasoning.selectEffort as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(openTargetSessionMock).toHaveBeenLastCalledWith(reasoning, 's:abcd', '修改思考强度');

    const permission = makePermissionManager();
    expect(await runPermission(permission, 's:abcd auto')).toBe(failed.text);
    expect((permission.setPermissionPreset as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(openTargetSessionMock).toHaveBeenLastCalledWith(permission, 's:abcd', '修改权限预设');

    const preset = makePresetManager();
    expect(await runPreset(preset, 's:abcd preset-b --default')).toBe(failed.text);
    expect((preset.setPresetOverride as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(openTargetSessionMock).toHaveBeenLastCalledWith(preset, 's:abcd', '修改 preset');
  });

  it('查看分支同样不继续读设置', async () => {
    openTargetSessionMock.mockResolvedValue(failed);

    const model = makeModelManager();
    expect(await runModel(model, 's:abcd')).toBe(failed.text);
    expect((model.getModelSettings as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(openTargetSessionMock).toHaveBeenLastCalledWith(model, 's:abcd', '读取模型配置');

    const reasoning = makeReasoningManager();
    expect(await runReasoning(reasoning, 's:abcd')).toBe(failed.text);
    expect((reasoning.getEffortSettings as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(openTargetSessionMock).toHaveBeenLastCalledWith(reasoning, 's:abcd', '读取思考强度');

    const permission = makePermissionManager();
    expect(await runPermission(permission, 's:abcd')).toBe(failed.text);
    expect((permission.getPermissionSettings as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(openTargetSessionMock).toHaveBeenLastCalledWith(permission, 's:abcd', '读取权限预设');

    const preset = makePresetManager();
    expect(await runPreset(preset, 's:abcd')).toBe(failed.text);
    expect((preset.getPresetSettings as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(openTargetSessionMock).toHaveBeenLastCalledWith(preset, 's:abcd', '读取 preset');
  });
});
