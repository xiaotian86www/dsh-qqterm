/**
 * /permission：权限预设的查看 / 切换
 *
 * manager 用替身，只验证「参数 → 调用 → 文案」；鉴权要求白名单（与 /model 不同），
 * 宿主侧真正写沙箱与审批策略的行为由 permission-presets.spec.ts 覆盖。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { ConfigSchema, type QQTermConfig } from '../../src/config.ts';
import type { PermissionPresetEntry, PermissionSwitchOutcome, SessionManager } from '../../src/session/index.ts';
import type { Logger } from '../../src/types.ts';
import { permissionCommand } from '../../src/commands/permission.ts';

const state = vi.hoisted(() => ({ sent: [] as string[] }));

vi.mock('../../src/shared/send-helper.ts', () => ({
  sendMarkdownChunked: async (_ctx: unknown, content: string): Promise<void> => {
    state.sent.push(content);
  },
}));

const config = ConfigSchema({
  appId: 'app',
  appSecret: 'secret',
  access: { owner: 'owner' },
} as QQTermConfig);
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const PRESETS: PermissionPresetEntry[] = [
  { id: 'read-only', name: 'read-only' },
  { id: 'workspace-write', name: 'workspace-write' },
  { id: 'danger-full-access', name: 'danger-full-access' },
  { id: 'auto', name: 'auto' },
];

interface StubOptions {
  presets?: PermissionPresetEntry[];
  current?: string;
  default?: string;
  outcome?: PermissionSwitchOutcome;
  noSession?: boolean;
}

function makeManager(options: StubOptions = {}) {
  return {
    getPermissionSettings: vi.fn(() => ({
      hasSession: !options.noSession,
      current: 'current' in options ? options.current : 'read-only',
      pendingAuto: false,
      default: options.default ?? 'read-only',
    })),
    listPermissionPresets: vi.fn(() => options.presets ?? PRESETS),
    setPermissionPreset: vi.fn(async (
      _scope: unknown,
      _peer: unknown,
      preset: string,
      _writeOptions?: { writeDefault?: boolean },
    ) => options.outcome ?? { ok: true, preset }),
  } as unknown as SessionManager;
}

function makeCtx(raw: string, senderId: string | undefined = 'owner'): SlashCommandHandlerContext {
  return {
    message: { senderId, kind: 'c2c', messageId: 'm1' },
    command: { raw },
  } as unknown as SlashCommandHandlerContext;
}

/** 跑一次命令：查看类走 sendMarkdownChunked，切换类直接返回文本 */
async function run(manager: SessionManager, raw = '', senderId: string | undefined = 'owner'): Promise<string> {
  state.sent.length = 0;
  const command = permissionCommand({ manager, config, logger });
  const result = await command.handler(makeCtx(raw, senderId));
  return typeof result === 'string' ? result : state.sent.at(-1) ?? '';
}

beforeEach(() => {
  state.sent.length = 0;
});

describe('/permission 命令声明与鉴权', () => {
  it('私聊可用，鉴权只认唯一绑定用户', () => {
    const command = permissionCommand({ manager: makeManager(), config, logger });
    expect(command.name).toBe('permission');
    expect(command.scope).toBe('all');
    const authorized = command.authorized as (ctx: { message: { senderId?: string } }) => boolean | string;
    // 这是唯一能关沙箱的指令，始终按 owner 判定
    expect(authorized({ message: { senderId: 'stranger' } })).toBeTypeOf('string');
    expect(authorized({ message: { senderId: 'owner' } })).toBe(true);
    expect(authorized({ message: {} })).toBeTypeOf('string');
  });

  it('owner 为空时拒绝（fail-closed）', () => {
    const empty = ConfigSchema({
      appId: 'app',
      appSecret: 'secret',
      access: { owner: '' },
    } as QQTermConfig);
    const command = permissionCommand({ manager: makeManager(), config: empty, logger });
    const authorized = command.authorized as (ctx: { message: { senderId?: string } }) => boolean | string;
    expect(authorized({ message: { senderId: 'anyone' } })).toBeTypeOf('string');
  });
});

describe('/permission（查看）', () => {
  it('分别显示当前与默认预设，再接可点击选项', async () => {
    const text = await run(makeManager({ current: 'workspace-write', default: 'read-only' }));
    expect(text).toContain('### 🛡️ 权限预设');
    expect(text).toContain('**当前**: 工作区内修改 (workspace-write)');
    expect(text).toContain('**默认**: 仅可查看 (read-only)');
    expect(text).toContain('text="/permission auto"');
    expect(text).toContain('/permission 自动审查 (auto) · EXP');
    // 当前项标 ✅，默认项不额外标
    expect(text).toContain('/permission 工作区内修改 (workspace-write) ✅');
    expect(text).not.toContain('立即生效');
  });

  it('取不到当前值时当前行显示占位，不丢默认行', async () => {
    const text = await run(makeManager({ current: undefined, default: 'read-only' }));
    expect(text).toContain('**当前**: —');
    expect(text).toContain('**默认**: 仅可查看 (read-only)');
  });

  it('没有会话时当前值就是待定或部署默认值', async () => {
    const text = await run(makeManager({ noSession: true, current: 'auto', default: 'read-only' }));
    expect(text).toContain('**当前**: 自动审查 (auto)');
    expect(text).toContain('/permission 自动审查 (auto) ✅');
  });

  it('部署没有配置权限预设时如实说没有', async () => {
    const text = await run(makeManager({ presets: [] }));
    expect(text).toBe('⚠️ 当前部署没有权限预设');
  });
});

describe('/permission（切换）', () => {
  it('切换成功只回一行结果', async () => {
    const manager = makeManager({
      current: 'read-only',
      default: 'workspace-write',
      outcome: { ok: true, preset: 'workspace-write' },
    });
    const text = await run(manager, 'workspace-write');
    expect(manager.setPermissionPreset).toHaveBeenCalledWith(
      'c2c',
      'owner',
      'workspace-write',
      { writeDefault: false },
    );
    expect(text).toBe('✅ 权限已切换: 工作区内修改 (workspace-write)');
  });

  it('只改当前值时给「设为默认」链接', async () => {
    const manager = makeManager({
      current: 'read-only',
      default: 'read-only',
      outcome: { ok: true, preset: 'workspace-write' },
    });
    const text = await run(manager, 'workspace-write');
    expect(text).toContain('text="/permission workspace-write --default" show="设为默认"');
  });

  it('没有会话时回执用「已设置」，不追加仅当前会话的说明', async () => {
    const manager = makeManager({
      noSession: true,
      current: 'read-only',
      default: 'workspace-write',
      outcome: { ok: true, preset: 'workspace-write' },
    });
    const text = await run(manager, 'workspace-write');
    expect(text).toBe('✅ 权限已设置: 工作区内修改 (workspace-write)');
  });

  it('切到当前预设是可重入的：只回一行，不再写会话', async () => {
    const manager = makeManager({
      current: 'auto',
      outcome: { ok: true, preset: 'auto', unchanged: true, sessionOnly: true },
    });
    const text = await run(manager, 'auto');

    expect(manager.setPermissionPreset).toHaveBeenCalled();
    expect(text.split('\n')).toEqual([
      '✅ 已是当前权限预设: 自动审查 (auto)',
      '> 💡 仅对当前会话有效，不改默认权限预设',
    ]);
  });

  it('切到 auto 补风险提示 +「只管一个会话」的说明', async () => {
    const manager = makeManager({
      current: 'read-only',
      outcome: { ok: true, preset: 'auto', sessionOnly: true },
    });
    const text = await run(manager, 'auto');
    expect(text.split('\n')).toEqual([
      '✅ 权限已切换: 自动审查 (auto)',
      '⚠️ 不启用沙箱，每次工具调用先由模型预审（额外消耗 token）',
      '> 💡 仅对当前会话有效，不改默认权限预设',
    ]);
  });

  it('auto 不能设为默认权限预设', async () => {
    const manager = makeManager({ current: 'read-only', outcome: { ok: false, reason: 'not-defaultable' } });
    const text = await run(manager, 'auto --default');
    expect(manager.setPermissionPreset).toHaveBeenCalledWith('c2c', 'owner', 'auto', { writeDefault: true });
    expect(text).toBe('❌ 自动审查 (auto) 不能设为默认权限预设');
  });

  it('带 --default 时同时写当前与默认值', async () => {
    const manager = makeManager({
      current: 'read-only',
      default: 'read-only',
      outcome: { ok: true, preset: 'workspace-write', defaultChanged: true },
    });
    const text = await run(manager, 'workspace-write --default');
    expect(text).toBe([
      '✅ 权限已切换: 工作区内修改 (workspace-write)',
      '✅ 默认权限已切换: 工作区内修改 (workspace-write)',
    ].join('\n'));
  });

  it('默认写失败不回滚当前值，只补一行原因', async () => {
    const text = await run(
      makeManager({
        current: 'read-only',
        default: 'read-only',
        outcome: { ok: true, preset: 'workspace-write', defaultChanged: true, defaultError: 'settings 只读' },
      }),
      'workspace-write --default',
    );
    expect(text).toContain('✅ 权限已切换: 工作区内修改 (workspace-write)');
    expect(text).toContain('⚠️ 默认权限没写成: settings 只读');
  });

  it('未知预设只报原因，不写会话', async () => {
    const manager = makeManager({ outcome: { ok: false, reason: 'unknown-preset' } });
    const text = await run(manager, 'nope');
    expect(text).toBe('⚠️ 未知权限预设: nope');
  });

  it('reset 不再特殊处理，按未知预设拒绝', async () => {
    const manager = makeManager({ outcome: { ok: false, reason: 'unknown-preset' } });
    const text = await run(manager, 'reset');
    expect(manager.setPermissionPreset).toHaveBeenCalledWith('c2c', 'owner', 'reset', { writeDefault: false });
    expect(text).toContain('未知权限预设: reset');
  });

  it('写入失败时把宿主错误原样带出（如 auto 集成下线）', async () => {
    const manager = makeManager({ outcome: { ok: false, reason: 'failed', message: 'auto-review: integration is closing' } });
    const text = await run(manager, 'auto');
    expect(text).toContain('切换失败: auto-review: integration is closing');
  });
});
