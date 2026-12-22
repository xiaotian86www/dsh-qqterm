/**
 * /worktree 与 /team：查看、设置「新会话」的两个开关，以及有会话时切换当前会话的团队模式。
 *
 * manager 用替身，只验证「参数 → 调用 → 文案」；开关的生命周期（建会话消费、
 * /new 与 /clear 不清）由 session-manager.spec.ts 覆盖。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { SessionManager } from '../../../src/features/session/index.ts';
import type { Logger } from '../../../src/types.ts';
import { teamCommand, worktreeCommand } from '../../../src/features/commands/session-mode.ts';

const state = vi.hoisted(() => ({ sent: [] as string[] }));

const sendText = async (content: string, _ttlMs?: number): Promise<void> => {
  state.sent.push(content);
};

const config = ConfigSchema({
  appId: 'app',
  appSecret: 'secret',
  access: { owner: 'owner' },
} as QQTermConfig);
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

interface StubOptions {
  /** 当前值：有会话时是会话的，没有会话时是待定值 */
  worktree?: boolean;
  team?: boolean;
  /** 能力服务在不在 */
  worktrees?: boolean;
  teams?: boolean;
  hasSession?: boolean;
  /** 切换团队模式时宿主返回的错误 */
  teamError?: string;
}

function makeManager(options: StubOptions = {}) {
  const hasSession = options.hasSession ?? false;
  const setWorktreeMode = vi.fn((_enabled: boolean): string | undefined =>
    hasSession ? '不支持修改当前会话的工作树' : undefined,
  );
  const setTeamMode = vi.fn(async (_enabled: boolean): Promise<string | undefined> => options.teamError);
  return {
    worktreesAvailable: vi.fn(() => options.worktrees ?? true),
    teamsAvailable: vi.fn(() => options.teams ?? true),
    getWorktreeSettings: vi.fn(() => ({ hasSession, current: options.worktree ?? false })),
    getTeamSettings: vi.fn(() => ({ hasSession, current: options.team ?? false })),
    setWorktreeMode,
    setTeamMode,
    currentSessionId: vi.fn(() => (hasSession ? 'session-1' : undefined)),
  } as unknown as SessionManager;
}

function makeCtx(raw: string, senderId: string | undefined = 'owner'): CommandContext {
  return { name: '', raw, text: raw, senderId: senderId as string };
}

async function run(
  mode: 'worktree' | 'team',
  manager: SessionManager,
  raw = '',
  senderId: string | undefined = 'owner',
): Promise<string> {
  state.sent.length = 0;
  const command = mode === 'worktree' ? worktreeCommand({ manager, config, logger, sendText }) : teamCommand({ manager, config, logger, sendText });
  const result = await command.handler(makeCtx(raw, senderId));
  return typeof result === 'string' ? result : state.sent.at(-1) ?? '';
}

beforeEach(() => {
  state.sent.length = 0;
});

describe('/worktree 与 /team 声明与鉴权', () => {
  it('两个命令都私聊可用，鉴权只认唯一绑定用户', () => {
    const manager = makeManager();
    for (const command of [worktreeCommand({ manager, config, logger, sendText }), teamCommand({ manager, config, logger, sendText })]) {
      expect(command.authorized).toBeUndefined();
    }
    expect(worktreeCommand({ manager, config, logger, sendText }).name).toBe('worktree');
    expect(teamCommand({ manager, config, logger, sendText }).name).toBe('team');
  });

  it('能力服务不在时声明为不可用', () => {
    const manager = makeManager({ worktrees: false, teams: false });
    expect(worktreeCommand({ manager, config, logger, sendText }).available?.()).toBe(false);
    expect(teamCommand({ manager, config, logger, sendText }).available?.()).toBe(false);
  });
});

describe('/worktree（查看）', () => {
  it('默认关：给出当前值、不可改的默认与两个可点击动作', async () => {
    const text = await run('worktree', makeManager());
    expect(text).toContain('### 🌳 工作树');
    expect(text).toContain('**当前**: 关');
    expect(text).toContain('**默认**: 关');
    expect(text).not.toContain('仅对新会话生效');
    expect(text).toContain('text="/worktree on"');
    expect(text).toContain('/worktree 关 ✅');
    expect(text).not.toContain('开 ✅');
  });

  it('开着时 ✅ 标在开，不标在关', async () => {
    const text = await run('worktree', makeManager({ worktree: true }));
    expect(text).toContain('**当前**: 开');
    expect(text).not.toContain('仅对新会话生效');
  });

  it('有会话时当前取会话状态，不提示仅对新会话生效', async () => {
    const text = await run('worktree', makeManager({ hasSession: true, worktree: true }));
    expect(text).toContain('**当前**: 开');
    expect(text).not.toContain('仅对新会话生效');
    expect(text).toContain('/worktree 开 ✅');
    expect(text).not.toContain('关 ✅');
  });
});

describe('/team（查看）', () => {
  it('标题为团队模式，动作是 /team', async () => {
    const text = await run('team', makeManager({ team: true }));
    expect(text).toContain('### 👥 团队模式');
    expect(text).toContain('**当前**: 开');
    expect(text).toContain('text="/team off"');
    expect(text).toContain('/team 开 ✅');
  });

  it('有会话时显示会话的当前值，不提示仅对新会话生效', async () => {
    const text = await run('team', makeManager({ hasSession: true, team: true }));
    expect(text).toContain('**当前**: 开');
    expect(text).toContain('/team 开 ✅');
    expect(text).not.toContain('/team 关 ✅');
    expect(text).not.toContain('仅对新会话生效');
  });
});

describe('/worktree 与 /team（设置）', () => {
  it('on / off 各写各的开关', async () => {
    const manager = makeManager();
    expect(await run('worktree', manager, 'on')).toBe('✅ 已开启工作树');
    expect(manager.setWorktreeMode).toHaveBeenCalledWith(true);

    const text = await run('team', manager, 'off');
    expect(text).toBe('✅ 已关闭团队模式');
    expect(manager.setTeamMode).toHaveBeenCalledWith(false);
  });

  it('有会话时 /worktree 拒绝修改并只回原因，不提示仅对新会话生效', async () => {
    const manager = makeManager({ hasSession: true });
    expect(await run('worktree', manager, 'off')).toBe('❌ 工作树切换失败: 不支持修改当前会话的工作树');
    expect(await run('worktree', manager, 'on')).toBe('❌ 工作树切换失败: 不支持修改当前会话的工作树');
    expect(manager.setWorktreeMode).toHaveBeenCalledWith(false);
    expect(manager.setWorktreeMode).toHaveBeenLastCalledWith(true);
  });

  it('有会话时 /team 切换当前会话，不提示仅对新会话生效', async () => {
    const manager = makeManager({ hasSession: true });
    expect(await run('team', manager, 'on')).toBe('✅ 已开启团队模式');
    expect(manager.setTeamMode).toHaveBeenCalledWith(true);
    expect(await run('team', manager, 'off')).toBe('✅ 已关闭团队模式');
    expect(manager.setTeamMode).toHaveBeenLastCalledWith(false);
  });

  it('切换团队模式失败时只回原因', async () => {
    const manager = makeManager({ hasSession: true, teamError: 'change Team mode from the root Session' });
    expect(await run('team', manager, 'on')).toBe('❌ 团队模式切换失败: change Team mode from the root Session');
  });

  it('只认 on / off，其它值回用法', async () => {
    const manager = makeManager();
    expect(await run('worktree', manager, 'maybe')).toBe('⚠️ 用法: /worktree on|off');
    expect(await run('worktree', manager, 'on off')).toBe('⚠️ 用法: /worktree on|off');
    expect(await run('team', manager, 'ON')).toBe('⚠️ 用法: /team on|off');
    expect(manager.setWorktreeMode).not.toHaveBeenCalled();
    expect(manager.setTeamMode).not.toHaveBeenCalled();
  });
});

describe('/worktree 与 /team（能力缺失）', () => {
  it('handler 按未知指令回绝，不写开关', async () => {
    const manager = makeManager({ worktrees: false, teams: false });
    const worktreeText = await run('worktree', manager, 'on');
    const teamText = await run('team', manager, 'on');
    expect(worktreeText).toContain('/worktree');
    expect(teamText).toContain('/team');
    expect(worktreeText).not.toContain('### 🌳 工作树');
    expect(manager.setWorktreeMode).not.toHaveBeenCalled();
    expect(manager.setTeamMode).not.toHaveBeenCalled();
  });
});
