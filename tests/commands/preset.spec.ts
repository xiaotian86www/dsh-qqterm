/**
 * /preset：查看当前与默认 preset；切换当前只在没有会话时可用
 *
 * manager 用替身，只验证「值 → 标注 → 按钮参数」；真正的写入与默认值语义
 * 由 session-manager.spec.ts 覆盖。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { ConfigSchema, type QQTermConfig } from '../../src/config.ts';
import type { PresetEntry, SessionManager } from '../../src/session/index.ts';
import type { Logger } from '../../src/types.ts';
import { presetCommand } from '../../src/commands/preset.ts';
import { buildCommandList } from '../../src/commands/index.ts';
import { visibleCommands } from '../../src/commands/availability.ts';

const state = vi.hoisted(() => ({ sent: [] as string[] }));

vi.mock('../../src/shared/send-helper.ts', () => ({
  sendMarkdownChunked: async (content: string): Promise<void> => {
    state.sent.push(content);
  },
}));

const config = ConfigSchema({
  appId: 'app',
  appSecret: 'secret',
  access: { owner: 'owner' },
} as QQTermConfig);
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const PRESETS: PresetEntry[] = [
  { id: 'alpha', name: 'Alpha' },
  { id: 'beta', name: 'Beta', isDefault: true },
  { id: 'gamma' },
];

interface StubOptions {
  presets?: PresetEntry[];
  /** 当前会话（或新会话待定值）的 preset */
  current?: string;
  /** 部署默认 preset */
  default?: string;
  unchanged?: boolean;
  defaultChanged?: boolean;
  defaultError?: string;
  fail?: 'unknown-preset' | 'session-immutable' | 'broken' | 'failed' | 'unavailable';
  available?: boolean;
  noSession?: boolean;
}

function makeManager(options: StubOptions = {}) {
  return {
    presetsAvailable: vi.fn(() => options.available ?? true),
    worktreesAvailable: vi.fn(() => true),
    teamsAvailable: vi.fn(() => true),
    workspaceRegistryAvailable: vi.fn(() => true),
    canMutateQueue: vi.fn(() => false),
    listPresets: vi.fn(async () => options.presets ?? PRESETS),
    getPresetSettings: vi.fn(() => ({
      hasSession: !options.noSession,
      current: options.current ?? 'beta',
      default: options.default ?? 'beta',
    })),
    setPresetOverride: vi.fn(async (
      _scope: unknown,
      _peer: unknown,
      id: string,
      _writeOptions?: { writeDefault?: boolean },
    ) => (
      options.fail
        ? { ok: false, reason: options.fail, message: options.fail === 'failed' ? 'write failed' : undefined }
        : {
            ok: true,
            presetId: id,
            ...(options.unchanged ? { unchanged: true } : {}),
            ...(options.defaultChanged ? { defaultChanged: true } : {}),
            ...(options.defaultError !== undefined ? { defaultError: options.defaultError } : {}),
          }
    )),
  } as unknown as SessionManager;
}

function makeCtx(raw = ''): SlashCommandHandlerContext {
  return {
    message: { senderId: 'owner', kind: 'c2c', messageId: 'm1' },
    command: { raw },
  } as unknown as SlashCommandHandlerContext;
}

/** 跑一次命令：查看类走 sendMarkdownChunked，切换类直接返回文本 */
async function run(manager: SessionManager, raw = ''): Promise<string> {
  state.sent.length = 0;
  const command = presetCommand({ manager, config, logger });
  const result = await command.handler(makeCtx(raw));
  return typeof result === 'string' ? result : state.sent.at(-1) ?? '';
}

beforeEach(() => {
  state.sent.length = 0;
});

describe('/preset（查看）', () => {
  it('有会话时显示当前与默认，列表链接只改默认值', async () => {
    const text = await run(makeManager({ current: 'alpha', default: 'beta' }));

    expect(text).toContain('**当前**: alpha');
    expect(text).toContain('**默认**: beta');
    expect(text).toContain('text="/preset beta --default" show="/preset Beta (beta) ✅"');
    expect(text).toContain('text="/preset alpha --default" show="/preset Alpha (alpha)"');
    expect(text).not.toContain('可用 preset');
  });

  it('没有会话时链接改当前值，✅ 跟着当前值走', async () => {
    const text = await run(makeManager({ noSession: true, current: 'alpha', default: 'beta' }));

    expect(text).toContain('**当前**: alpha');
    expect(text).toContain('text="/preset alpha" show="/preset Alpha (alpha) ✅"');
    expect(text).toContain('text="/preset beta" show="/preset Beta (beta)"');
  });

  it('列表没标 isDefault 时用视图里的默认值', async () => {
    const text = await run(makeManager({
      current: 'gamma',
      default: 'gamma',
      presets: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }, { id: 'gamma' }],
    }));

    expect(text).toContain('**当前**: gamma');
    expect(text).toContain('**默认**: gamma');
    expect(text).toContain('text="/preset gamma --default" show="/preset gamma ✅"');
  });
});

describe('/preset（切换）', () => {
  it('有会话时不带 --default：拒绝改当前，只给默认值入口', async () => {
    const manager = makeManager({ current: 'alpha', default: 'alpha', fail: 'session-immutable' });
    const text = await run(manager, 'beta');

    expect(manager.setPresetOverride).toHaveBeenCalledWith('c2c', 'owner', 'beta', { writeDefault: false });
    expect(text.split('\n')[0]).toBe('❌ preset 不能修改当前会话，只支持默认值');
    expect(text).toContain('text="/preset beta --default"');
  });

  it('有会话时带 --default：只改默认值并说明生效范围', async () => {
    const manager = makeManager({ current: 'alpha', default: 'alpha', defaultChanged: true });
    const text = await run(manager, 'beta --default');

    expect(manager.setPresetOverride).toHaveBeenCalledWith('c2c', 'owner', 'beta', { writeDefault: true });
    expect(text.split('\n')).toEqual([
      '✅ 默认 preset 已切换: beta',
      '> 💡 对新建会话生效',
    ]);
  });

  it('没有会话时切换成功回显 preset id', async () => {
    const manager = makeManager({ noSession: true, current: 'alpha', default: 'alpha' });
    const text = await run(manager, 'beta');

    expect(manager.setPresetOverride).toHaveBeenCalledWith('c2c', 'owner', 'beta', { writeDefault: false });
    expect(text.split('\n')[0]).toBe('✅ preset 已设置: beta');
    expect(text).toContain('<qqbot-cmd-input text="/preset beta --default" show="设为默认"/>');
  });

  it('没有会话时带 --default 同时改当前与默认值', async () => {
    const text = await run(
      makeManager({ noSession: true, current: 'alpha', default: 'alpha', defaultChanged: true }),
      'beta --default',
    );
    expect(text.split('\n')).toEqual([
      '✅ preset 已设置: beta',
      '✅ 默认 preset 已切换: beta',
    ]);
  });

  it('没有会话时切到当前值是幂等的，只回一行', async () => {
    const manager = makeManager({ noSession: true, current: 'beta', default: 'beta', unchanged: true });
    const text = await run(manager, 'beta');

    expect(text).toBe('✅ 已是当前 preset: beta');
  });

  it('未知 preset 给警告', async () => {
    const text = await run(makeManager({ fail: 'unknown-preset' }), 'nope');

    expect(text).toBe('⚠️ 未知 preset: nope');
  });

  it('preset 加载失败给原因', async () => {
    const text = await run(makeManager({ fail: 'broken' }), 'beta');

    expect(text).toBe('❌ preset beta 加载失败: 未知错误');
  });

  it('写入失败给原因', async () => {
    const text = await run(makeManager({ fail: 'failed' }), 'beta');

    expect(text).toBe('❌ preset 切换失败: write failed');
  });

  it('部署里没有注册表时与查看同一句提示', async () => {
    const text = await run(makeManager({ fail: 'unavailable' }), 'beta');

    expect(text).toBe('⚠️ 当前部署无可用的 agent preset');
  });

  it('默认写失败不回滚当前值，只补一行原因', async () => {
    const text = await run(
      makeManager({ noSession: true, current: 'alpha', default: 'alpha', defaultChanged: true, defaultError: 'settings 只读' }),
      'beta --default',
    );
    expect(text).toContain('✅ preset 已设置: beta');
    expect(text).toContain('⚠️ 默认 preset 没写成: settings 只读');
  });
});

describe('/preset 注册与能力门控', () => {
  it('始终注册，可见性随能力翻转现查', () => {
    let available = false;
    const manager = makeManager();
    (manager.presetsAvailable as ReturnType<typeof vi.fn>).mockImplementation(() => available);
    const commands = buildCommandList({ manager, config, logger });
    const namesOf = (list: typeof commands): string[] =>
      list.flatMap((command) => (Array.isArray(command.name) ? command.name : [command.name]));

    expect(namesOf(commands)).toContain('preset');
    expect(namesOf(visibleCommands(commands))).not.toContain('preset');
    available = true;
    expect(namesOf(visibleCommands(commands))).toContain('preset');
  });

  it('能力不可用时按未知指令回绝，不查 preset', async () => {
    const manager = makeManager({ available: false });

    expect(await run(manager)).toContain('⚠️ 没有 `/preset` 这个指令。');
    expect(manager.listPresets).not.toHaveBeenCalled();
  });
});
