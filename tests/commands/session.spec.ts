/**
 * /new 与 /reset：开新会话；/new 可顺带指定工作区，/reset 会先停掉当前会话
 *
 * manager 用替身，只验证「参数 → 调用顺序 → 文案」。关键是顺序：**先解析目标
 * 再动会话**，路径写错不能把当前会话弄丢。
 */
import { describe, it, expect, vi } from 'vitest';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { ConfigSchema, type QQTermConfig } from '../../src/config.ts';
import { WorktreeError, type SessionManager } from '../../src/session/index.ts';
import type { Logger } from '../../src/types.ts';
import type { CommandDeps } from '../../src/commands/types.ts';
import { compactCommand, newCommand, parseNewArgs, resetCommand } from '../../src/commands/session.ts';
import { sessionDiffLink, sessionReplyLink, sessionResumeLink, sessionStatusLink, sessionStopLink } from '../../src/transport/session-source.ts';
import { installSendText } from '../../src/shared/send-helper.ts';
import type { SessionConfirmRequest } from '../../src/features/session-confirm.ts';
import type { InboundQuoteState } from '../../src/transport/inbound-state.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const config = ConfigSchema({
  appId: 'app',
  appSecret: 'secret',
  access: { owner: 'user1' },
} as QQTermConfig);

// 回执底部的入口按场景拼：前台给回复、状态、差异与停止，后台再加切换；
// 停止入口恒定给，点开由 /stop 自己回答有没有在进行中的活；
// 前台入口带新会话短 id，旧回执点开仍作用于那个会话。
const foregroundLinks = (sessionId: string): string =>
  `${sessionReplyLink(sessionId)} · ${sessionStatusLink(sessionId)} · ${sessionDiffLink(sessionId)} · ${sessionStopLink(sessionId)}`;
const BACKGROUND_LINKS = `${sessionReplyLink('session-abcdef123')} · ${sessionStatusLink('session-abcdef123')} · ${sessionDiffLink('session-abcdef123')} · ${sessionResumeLink('session-abcdef123')} · ${sessionStopLink('session-abcdef123')}`;

function makeManager() {
  return {
    remove: vi.fn(async () => {}),
    promptNewSession: vi.fn(async () => ({ sessionId: 's1' })),
    startBackgroundSession: vi.fn(async () => ({ sessionId: 'session-abcdef123' })),
    chatWorkspaceInfo: vi.fn(async () => ({ title: 'repo', path: 'D:\\repo', missing: false })),
    workspaceRegistryAvailable: vi.fn(() => true),
    worktreesAvailable: vi.fn(() => true),
    teamsAvailable: vi.fn(() => true),
    setPendingWorktree: vi.fn(),
    setPendingTeam: vi.fn(),
    pendingWorktreeEnabled: vi.fn(() => false),
    pendingTeamEnabled: vi.fn(() => false),
    worktreeUnavailableText: vi.fn(() => undefined as string | undefined),
    resolveWorkspace: vi.fn(() => ({ ok: true as const, title: 'repo', path: 'D:\\repo', isNew: false })),
    changeChatWorkspace: vi.fn(async () => ({ ok: true as const, title: 'repo', path: 'D:\\repo', isNew: false })),
    // 默认没有当前会话：既有用例不该被确认门禁挡住
    currentSessionId: vi.fn(() => undefined as string | undefined),
    size: 0,
  };
}

type ManagerStub = ReturnType<typeof makeManager>;

function makeCtx(
  raw: string,
  senderId = 'user1',
  name = 'new',
  quote?: InboundQuoteState,
): SlashCommandHandlerContext {
  return {
    message: { senderId, kind: 'c2c', messageId: 'm1' },
    command: { name, raw },
    state: quote === undefined ? {} : { quote },
  } as unknown as SlashCommandHandlerContext;
}

async function run(
  manager: ManagerStub,
  raw = '',
  senderId = 'user1',
  quote?: InboundQuoteState,
): Promise<string> {
  // 带端内指令的回执走 markdown 通道：把发出去的分片收起来当返回值断言
  const sent: string[] = [];
  const ctx = makeCtx(raw, senderId, 'new', quote) as unknown as Record<string, unknown>;
  ctx.bot = {
    sendMarkdown: async (_target: unknown, text: string) => {
      sent.push(text);
    },
  };
  installSendText(async (content) => {
    sent.push(String(content));
  });
  ctx.replyTarget = { scope: 'c2c', targetId: senderId };
  const command = newCommand({ manager: manager as unknown as SessionManager, config, logger });
  const result = await command.handler(ctx as unknown as SlashCommandHandlerContext);
  return sent.length > 0 ? sent.join('\n') : (typeof result === 'string' ? result : '');
}

function makeResetManager(stopped = true, allStopped = 0) {
  return {
    resetCurrentSession: vi.fn(async () => stopped),
    resetAllSessions: vi.fn(async () => allStopped),
    currentSessionId: vi.fn(() => undefined as string | undefined),
    size: 0,
  };
}

type ResetManagerStub = ReturnType<typeof makeResetManager>;

async function runReset(manager: ResetManagerStub, raw = '', name = 'reset'): Promise<string> {
  const command = resetCommand({ manager } as unknown as CommandDeps);
  const result = await command.handler(makeCtx(raw, 'user1', name));
  return typeof result === 'string' ? result : '';
}

describe('/new 命令声明', () => {
  it('只有 new 一个名字，且不限作用域', () => {
    const command = newCommand({ manager: makeManager() as unknown as SessionManager, config, logger });
    expect(command.name).toBe('new');
    expect(command.scope).toBe('all');
  });
});

describe('/reset /clear 命令声明', () => {
  it('clear 是主名，reset 是别名，且不限作用域', () => {
    const command = resetCommand({ manager: makeResetManager() as unknown as SessionManager });
    expect(command.name).toEqual(['clear', 'reset']);
    expect(command.scope).toBe('all');
  });
});

describe('/reset /clear', () => {
  it('停掉当前会话并开启新会话', async () => {
    const manager = makeResetManager(true);

    expect(await runReset(manager)).toBe('✅ 已停止当前会话，并开启新会话');
    expect(manager.resetCurrentSession).toHaveBeenCalledWith();
  });

  it('没有当前会话时只报已开启', async () => {
    const manager = makeResetManager(false);

    expect(await runReset(manager, '', 'clear')).toBe('✅ 已开启新会话');
    expect(manager.resetCurrentSession).toHaveBeenCalledWith();
  });

  it('带工作区参数时拒绝，并提示改用 /new', async () => {
    const manager = makeResetManager();

    const text = await runReset(manager, 'repo', 'clear');

    expect(text).toBe('⚠️ /clear 不支持指定工作区\n换工作区用 /new --dir <工作区|路径>。');
    expect(manager.resetCurrentSession).not.toHaveBeenCalled();
    expect(manager.resetAllSessions).not.toHaveBeenCalled();
  });

  it('/reset all 停掉所有会话，并用数量回执', async () => {
    const manager = makeResetManager(true, 3);

    expect(await runReset(manager, 'all')).toBe('✅ 已停止 3 个会话，并开启新会话');
    expect(manager.resetAllSessions).toHaveBeenCalledWith();
    expect(manager.resetCurrentSession).not.toHaveBeenCalled();
  });

  it('/clear all 没有可停的会话时只报已开启', async () => {
    const manager = makeResetManager(true, 0);

    expect(await runReset(manager, 'all', 'clear')).toBe('✅ 已开启新会话');
    expect(manager.resetAllSessions).toHaveBeenCalledWith();
    expect(manager.resetCurrentSession).not.toHaveBeenCalled();
  });
});

describe('/new（不带参数）', () => {
  it('留在当前工作区：只开新会话，不碰工作区', async () => {
    const manager = makeManager();
    expect(await run(manager)).toBe('✅ 已开启新会话');
    expect(manager.remove).toHaveBeenCalledWith();
    expect(manager.changeChatWorkspace).not.toHaveBeenCalled();
    expect(manager.resolveWorkspace).not.toHaveBeenCalled();
  });

  it('不带参数时不受白名单限制', async () => {
    const manager = makeManager();
    expect(await run(manager, '', 'stranger')).toBe('✅ 已开启新会话');
    expect(manager.remove).toHaveBeenCalled();
  });

  it('--worktree：交出意图，回执与普通 /new 一样', async () => {
    const manager = makeManager();
    const text = await run(manager, '--worktree');

    expect(text).toBe('✅ 已开启新会话');
    expect(text.split('\n')).toHaveLength(1);
    expect(manager.remove).toHaveBeenCalledWith();
    expect(manager.setPendingWorktree).toHaveBeenCalledTimes(1);
    expect(manager.changeChatWorkspace).not.toHaveBeenCalled();
  });

  it('-w 是 --worktree 的别名', async () => {
    const manager = makeManager();
    expect(await run(manager, '-w')).toBe('✅ 已开启新会话');
    expect(manager.setPendingWorktree).toHaveBeenCalledTimes(1);
  });

  it('没有 worktrees 服务：按未知参数处理，不动会话', async () => {
    const manager = { ...makeManager(), worktreesAvailable: vi.fn(() => false) };

    const text = await run(manager, '--worktree');

    expect(text).toBe('⚠️ 未知参数: --worktree · 用法: /help new');
    expect(manager.remove).not.toHaveBeenCalled();
    expect(manager.setPendingWorktree).not.toHaveBeenCalled();
  });

});

describe('parseNewArgs', () => {
  it('一段裸文字是提示词，多段要引号或 --', () => {
    expect(parseNewArgs('修一下')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: '修一下', error: undefined });
    expect(parseNewArgs('"看下 这个 bug"')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: '看下 这个 bug', error: undefined });
    expect(parseNewArgs('看下这个 bug')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ 提示词只能一段：有空格就用引号包起来，或写到 `--` 之后 · 用法: /help new' });
    expect(parseNewArgs('')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: undefined });
  });

  it('--dir 与 -d 取后一个 token 作工作区，其余是提示词', () => {
    expect(parseNewArgs('--dir repo')).toEqual({ arg: 'repo', worktree: false, team: false, background: false, prompt: undefined, error: undefined });
    expect(parseNewArgs('-d repo 修一下')).toEqual({ arg: 'repo', worktree: false, team: false, background: false, prompt: '修一下', error: undefined });
    expect(parseNewArgs('-w --dir repo 修一下')).toEqual({ arg: 'repo', worktree: true, team: false, background: false, prompt: '修一下', error: undefined });
    expect(parseNewArgs('--worktree')).toEqual({ arg: '', worktree: true, team: false, background: false, prompt: undefined, error: undefined });
  });

  it('--team 与 -t 交出团队意图', () => {
    expect(parseNewArgs('--team')).toEqual({ arg: '', worktree: false, team: true, background: false, prompt: undefined, error: undefined });
    expect(parseNewArgs('-t 修一下')).toEqual({ arg: '', worktree: false, team: true, background: false, prompt: '修一下', error: undefined });
    expect(parseNewArgs('-tb')).toEqual({ arg: '', worktree: false, team: true, background: true, prompt: undefined, error: undefined });
    expect(parseNewArgs('--team -w')).toEqual({ arg: '', worktree: true, team: true, background: false, prompt: undefined, error: undefined });
  });

  it('成对引号里的空格算同一个 token', () => {
    expect(parseNewArgs('--dir "D:\\My Repo"')).toEqual({ arg: 'D:\\My Repo', worktree: false, team: false, background: false, prompt: undefined, error: undefined });
    expect(parseNewArgs("-d 'D:\\My Repo' -w")).toEqual({ arg: 'D:\\My Repo', worktree: true, team: false, background: false, prompt: undefined, error: undefined });
  });

  it('参数写在提示词前后都生效，但提示词只收一段', () => {
    expect(parseNewArgs('--dir repo -w 修一下')).toEqual({ arg: 'repo', worktree: true, team: false, background: false, prompt: '修一下', error: undefined });
    expect(parseNewArgs('修一下 -w')).toEqual({ arg: '', worktree: true, team: false, background: false, prompt: '修一下', error: undefined });
    expect(parseNewArgs('修一下 --dir repo 再跑测试')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ 提示词只能一段：有空格就用引号包起来，或写到 `--` 之后 · 用法: /help new' });
  });

  it('提示词带空格时用引号包住，或写到 `--` 之后', () => {
    expect(parseNewArgs('"看下 -w 这个参数"')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: '看下 -w 这个参数', error: undefined });
    expect(parseNewArgs('-- 看下 -w 这个参数')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: '看下 -w 这个参数', error: undefined });
    expect(parseNewArgs('-d "-w"')).toEqual({ arg: '-w', worktree: false, team: false, background: false, prompt: undefined, error: undefined });
  });

  it('--dir=值 与 --dir 值等价', () => {
    expect(parseNewArgs('--dir=repo 修一下')).toEqual({ arg: 'repo', worktree: false, team: false, background: false, prompt: '修一下', error: undefined });
    expect(parseNewArgs('--dir="D:\\My Repo"')).toEqual({ arg: 'D:\\My Repo', worktree: false, team: false, background: false, prompt: undefined, error: undefined });
    expect(parseNewArgs('--dir=')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ --dir 后要跟工作区 · 用法: /help new' });
  });

  it('-- 之后一律当提示词', () => {
    expect(parseNewArgs('--dir repo -- 看下 --prompt 这个参数')).toEqual({ arg: 'repo', worktree: false, team: false, background: false, prompt: '看下 --prompt 这个参数', error: undefined });
    expect(parseNewArgs('修一下 -- 再跑测试')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ 提示词只能一段：有空格就用引号包起来，或写到 `--` 之后 · 用法: /help new' });
    expect(parseNewArgs('--')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: undefined });
  });

  it('不认识的参数都回未知参数', () => {
    expect(parseNewArgs('--prompt 修一下')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ 未知参数: --prompt · 用法: /help new' });
    expect(parseNewArgs('-p 修一下')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ 未知参数: -p · 用法: /help new' });
    expect(parseNewArgs('--nope 修一下')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ 未知参数: --nope · 用法: /help new' });
  });

  it('引号没闭合只回错误', () => {
    expect(parseNewArgs('--dir "D:\\My Repo')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ 引号没有闭合 · 用法: /help new' });
  });

  it('--dir 缺值时只回参数错', () => {
    expect(parseNewArgs('--dir')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ --dir 后要跟工作区 · 用法: /help new' });
    // 解析失败就不给部分结果：写错时开关一律按未写处理
    expect(parseNewArgs('-w -d')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ --dir 后要跟工作区 · 用法: /help new' });
    expect(parseNewArgs('--dir -w')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ --dir 后要跟工作区 · 用法: /help new' });
    expect(parseNewArgs('--dir ""')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ --dir 后要跟工作区 · 用法: /help new' });
  });

  it('--background / -b 是后台开关，不参与提示词', () => {
    expect(parseNewArgs('-b 修一下')).toEqual({ arg: '', worktree: false, team: false, background: true, prompt: '修一下', error: undefined });
    expect(parseNewArgs('--background --dir repo 修一下')).toEqual({ arg: 'repo', worktree: false, team: false, background: true, prompt: '修一下', error: undefined });
    expect(parseNewArgs('-b -w')).toEqual({ arg: '', worktree: true, team: false, background: true, prompt: undefined, error: undefined });
  });

  it('开关可以合写：-wb / -bw 等于 -w -b', () => {
    expect(parseNewArgs('-wb')).toEqual({ arg: '', worktree: true, team: false, background: true, prompt: undefined, error: undefined });
    expect(parseNewArgs('-bw 修一下')).toEqual({ arg: '', worktree: true, team: false, background: true, prompt: '修一下', error: undefined });
    expect(parseNewArgs('-wbd repo 修一下')).toEqual({ arg: 'repo', worktree: true, team: false, background: true, prompt: '修一下', error: undefined });
    expect(parseNewArgs('-dw repo')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ 未知参数: -dw · 用法: /help new' });
  });

  it('--prompt / -p 按未知参数回绝', () => {
    expect(parseNewArgs('--prompt 修一下')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ 未知参数: --prompt · 用法: /help new' });
    expect(parseNewArgs('-p 修一下')).toEqual({ arg: '', worktree: false, team: false, background: false, prompt: undefined, error: '⚠️ 未知参数: -p · 用法: /help new' });
  });
});

describe('/new --dir', () => {
  it('先开新会话再换工作区，工作区并进首行', async () => {
    const manager = makeManager();
    const text = await run(manager, '--dir repo');

    expect(manager.remove).toHaveBeenCalledWith();
    expect(manager.changeChatWorkspace).toHaveBeenCalledWith('c2c', 'user1', 'repo');
    // 顺序：先 remove 再改目录（改目录只在会话没落盘时生效）
    const removeAt = manager.remove.mock.invocationCallOrder[0] ?? 0;
    const changeAt = manager.changeChatWorkspace.mock.invocationCallOrder[0] ?? 0;
    expect(removeAt).toBeLessThan(changeAt);
    expect(text).toBe('✅ 已在工作区 repo 开启新会话');
  });

  it('目标解析失败时不动当前会话', async () => {
    const manager = {
      remove: vi.fn(async () => {}),
      pendingWorktreeEnabled: vi.fn(() => false),
      workspaceRegistryAvailable: vi.fn(() => true),
      resolveWorkspace: vi.fn(() => ({ ok: false as const, reason: 'missing' as const, path: 'D:\\nope' })),
      changeChatWorkspace: vi.fn(async () => ({ ok: true as const, title: 'x', path: 'x', isNew: false })),
    };

    const text = await run(manager, '--dir D:\\nope');

    expect(manager.remove).not.toHaveBeenCalled();
    expect(manager.changeChatWorkspace).not.toHaveBeenCalled();
    expect(text).toContain('路径不存在或不是目录: `D:\\nope`');
  });

  it('没有 registry 的部署不能按名字新建，提示用绝对路径', async () => {
    const manager = {
      remove: vi.fn(async () => {}),
      pendingWorktreeEnabled: vi.fn(() => false),
      workspaceRegistryAvailable: vi.fn(() => false),
      resolveWorkspace: vi.fn(() => ({ ok: false as const, reason: 'unavailable' as const, arg: 'repo' })),
      changeChatWorkspace: vi.fn(async () => ({ ok: true as const, title: 'x', path: 'x', isNew: false })),
    };

    const text = await run(manager, '--dir repo');

    expect(text).toContain('只支持绝对路径');
    expect(text).toContain('/new --dir D:\\项目\\目录');
    expect(manager.remove).not.toHaveBeenCalled();
  });

  it('换目录在 remove 之后仍失败时如实报告（不回「已开启」）', async () => {
    const manager = {
      remove: vi.fn(async () => {}),
      pendingWorktreeEnabled: vi.fn(() => false),
      workspaceRegistryAvailable: vi.fn(() => true),
      resolveWorkspace: vi.fn(() => ({ ok: true as const, title: 'repo', path: 'D:\\repo', isNew: false })),
      changeChatWorkspace: vi.fn(async () => ({ ok: false as const, reason: 'missing' as const, path: 'D:\\repo' })),
      currentSessionId: vi.fn(() => undefined as string | undefined),
      size: 0,
    };

    const text = await run(manager, '--dir repo');
    expect(text).toContain('路径不存在或不是目录');
    expect(text).not.toContain('已开启新会话');
  });

  it('没有 registry 时用法页只列路径写法', () => {
    const named = newCommand({ manager: makeManager() as unknown as SessionManager, config, logger });
    expect(named.usage).toContain('`/new --dir <工作区>`');
    expect(named.usage).toContain('`--dir` 认工作区标题、目录名或绝对路径');

    const pathOnly = newCommand({
      manager: { ...makeManager(), workspaceRegistryAvailable: vi.fn(() => false) } as unknown as SessionManager,
      config,
      logger,
    });
    expect(pathOnly.usage).toContain('`/new --dir <路径>`');
    expect(pathOnly.usage).not.toContain('认工作区标题');
  });

  it('没有 registry 时回执只显示路径，不重复末段目录名', async () => {
    const manager = {
      remove: vi.fn(async () => {}),
      pendingWorktreeEnabled: vi.fn(() => false),
      workspaceRegistryAvailable: vi.fn(() => false),
      resolveWorkspace: vi.fn(() => ({ ok: true as const, title: 'repo', path: 'D:\\repo', isNew: true })),
      changeChatWorkspace: vi.fn(async () => ({ ok: true as const, title: 'repo', path: 'D:\\repo', isNew: true })),
      currentSessionId: vi.fn(() => undefined as string | undefined),
      size: 0,
    };

    const text = await run(manager, '--dir D:\\repo');

    expect(text).toBe('✅ 已在工作区 `D:\\repo` 开启新会话');
  });

  it('非绑定用户不能改工作区，且不动会话', async () => {
    const manager = makeManager();
    const text = await run(manager, '--dir repo', 'stranger');

    expect(manager.remove).not.toHaveBeenCalled();
    expect(manager.changeChatWorkspace).not.toHaveBeenCalled();
    expect(text).toContain('仅限绑定用户可用');
  });

  it('--worktree 与路径同时给：换完工作区再交出意图，工作区并进首行', async () => {
    const manager = makeManager();

    const text = await run(manager, '-w --dir "D:\\My Repo"');

    expect(manager.resolveWorkspace).toHaveBeenCalledWith('D:\\My Repo');
    expect(manager.changeChatWorkspace).toHaveBeenCalledWith('c2c', 'user1', 'D:\\My Repo');
    expect(manager.setPendingWorktree).toHaveBeenCalledTimes(1);
    expect(text).toBe('✅ 已在工作区 repo 开启新会话');
  });

  it('用法页只在有 worktrees 服务时列 --worktree', () => {
    const withService = newCommand({ manager: makeManager() as unknown as SessionManager, config, logger });
    expect(withService.usage).toContain('`/new --worktree`');

    const noService = newCommand({
      manager: { ...makeManager(), worktreesAvailable: vi.fn(() => false) } as unknown as SessionManager,
      config,
      logger,
    });
    expect(noService.usage).not.toContain('--worktree');
  });
});

describe('/new --team', () => {
  it('--team 交出意图，回执不再标团队模式', async () => {
    const manager = makeManager();

    const text = await run(manager, '--team');

    expect(text).toBe('✅ 已开启新会话');
    expect(manager.setPendingTeam).toHaveBeenCalledTimes(1);
    expect(manager.setPendingWorktree).not.toHaveBeenCalled();
    expect(manager.remove).toHaveBeenCalledWith();
  });

  it('-t 是 --team 的别名', async () => {
    const manager = makeManager();

    expect(await run(manager, '-t')).toBe('✅ 已开启新会话');
    expect(manager.setPendingTeam).toHaveBeenCalledTimes(1);
  });

  it('带提示词：回执只说会话已开启', async () => {
    const manager = makeManager();

    expect(await run(manager, '--team 修一下')).toBe(`✅ 已开启新会话\n\n${foregroundLinks('s1')}`);
    expect(manager.promptNewSession).toHaveBeenCalledWith('c2c', 'user1', 'user1', '修一下', { scope: 'c2c', targetId: 'user1' });
  });

  it('团队没开成：会话照常，另起一行说原因', async () => {
    const manager = {
      ...makeManager(),
      promptNewSession: vi.fn(async () => ({ sessionId: 's1', teamError: 'flush failed' })),
    };

    const text = await run(manager, '--team 修一下');

    expect(text).toBe(`✅ 已开启新会话\n⚠️ 团队模式没开: flush failed\n\n${foregroundLinks('s1')}`);
  });

  it('没有 agentTeams 服务：按未知参数处理，不动会话', async () => {
    const manager = { ...makeManager(), teamsAvailable: vi.fn(() => false) };

    const text = await run(manager, '--team');

    expect(text).toBe('⚠️ 未知参数: --team · 用法: /help new');
    expect(manager.remove).not.toHaveBeenCalled();
    expect(manager.setPendingTeam).not.toHaveBeenCalled();
  });

  it('用法页只在有 agentTeams 服务时列 --team', () => {
    const withService = newCommand({ manager: makeManager() as unknown as SessionManager, config, logger });
    expect(withService.usage).toContain('`/new --team`');

    const noService = newCommand({
      manager: { ...makeManager(), teamsAvailable: vi.fn(() => false) } as unknown as SessionManager,
      config,
      logger,
    });
    expect(noService.usage).not.toContain('--team');
  });
});

describe('/new <提示词>', () => {
  it('立刻开会话并把提示词发出去，先清指针再发', async () => {
    const manager = makeManager();

    expect(await run(manager, '修复登录页闪退')).toBe(`✅ 已开启新会话\n\n${foregroundLinks('s1')}`);
    expect(manager.promptNewSession).toHaveBeenCalledWith('c2c', 'user1', 'user1', '修复登录页闪退', { scope: 'c2c', targetId: 'user1' });
    const removeAt = manager.remove.mock.invocationCallOrder[0] ?? 0;
    const promptAt = manager.promptNewSession.mock.invocationCallOrder[0] ?? 0;
    expect(removeAt).toBeLessThan(promptAt);
  });

  it('--worktree 写在提示词后面也生效', async () => {
    const manager = makeManager();

    expect(await run(manager, '看下这个参数 -w')).toBe(`✅ 已开启新会话\n\n${foregroundLinks('s1')}`);
    expect(manager.setPendingWorktree).toHaveBeenCalledTimes(1);
    expect(manager.promptNewSession).toHaveBeenCalledWith('c2c', 'user1', 'user1', '看下这个参数', { scope: 'c2c', targetId: 'user1' });
  });

  it('带 --dir 时先换目录再发提示词，工作区并进首行', async () => {
    const manager = makeManager();

    const text = await run(manager, '--dir repo 修一下');

    expect(manager.changeChatWorkspace).toHaveBeenCalledWith('c2c', 'user1', 'repo');
    expect(manager.promptNewSession).toHaveBeenCalledWith('c2c', 'user1', 'user1', '修一下', { scope: 'c2c', targetId: 'user1' });
    expect(text).toBe(`✅ 已在工作区 repo 开启新会话\n\n${foregroundLinks('s1')}`);
  });

  it('--worktree 与提示词同时给：建树回执就是首行', async () => {
    const manager = {
      ...makeManager(),
      promptNewSession: vi.fn(async () => ({ sessionId: 's2', worktreeReceipt: { baseCommit: '6b1f02c0ffee', parent: 'main' }, })),
    };

    const text = await run(manager, '--worktree 查一下为什么启动慢');

    expect(manager.setPendingWorktree).toHaveBeenCalledTimes(1);
    expect(text).toBe(`✅ 已在工作区 repo 开启新会话（从 \`main\` 拉出新工作树）\n\n${foregroundLinks('s2')}`);
  });

  it('--worktree 在非 Git 目录：动会话之前回绝，不留下意图', async () => {
    const manager = {
      ...makeManager(),
      worktreeUnavailableText: vi.fn(() => '❌ 没能建工作树: 目录不是 Git 仓库'),
    };

    const text = await run(manager, '--worktree 查一下');

    expect(text).toBe('❌ 没能建工作树: 目录不是 Git 仓库');
    expect(manager.remove).not.toHaveBeenCalled();
    expect(manager.setPendingWorktree).not.toHaveBeenCalled();
    expect(manager.promptNewSession).not.toHaveBeenCalled();
  });

  it('--background --worktree 在非 Git 目录：不启动后台会话', async () => {
    const manager = {
      ...makeManager(),
      worktreeUnavailableText: vi.fn(() => '❌ 没能建工作树: 目录不是 Git 仓库'),
    };

    const text = await run(manager, '-b -w 修一下');

    expect(text).toBe('❌ 没能建工作树: 目录不是 Git 仓库');
    expect(manager.startBackgroundSession).not.toHaveBeenCalled();
  });

  it('--dir 与 --worktree 同给：工作区融进同一句，不再单说路径', async () => {
    const manager = {
      ...makeManager(),
      promptNewSession: vi.fn(async () => ({
        sessionId: 's2',
        worktreeReceipt: { baseCommit: '6b1f02c0ffee', parent: 'main' },
      })),
    };

    const text = await run(manager, '--dir repo --worktree 查一下');

    expect(text).toBe(`✅ 已在工作区 repo 开启新会话（从 \`main\` 拉出新工作树）\n\n${foregroundLinks('s2')}`);
  });

  it('建树回执与团队失败并存：首行不写团队模式，另起一行交代失败', async () => {
    const manager = {
      ...makeManager(),
      promptNewSession: vi.fn(async () => ({
        sessionId: 's2',
        worktreeReceipt: { baseCommit: '6b1f02c0ffee', parent: 'main' },
        teamError: 'flush failed',
      })),
    };

    const text = await run(manager, '--worktree --team 查一下');

    expect(text).toBe(
      `✅ 已在工作区 repo 开启新会话（从 \`main\` 拉出新工作树）\n`
      + `⚠️ 团队模式没开: flush failed\n\n${foregroundLinks('s2')}`,
    );
  });

  it('提示词没发出去时会话照常回执，另起一行说明', async () => {
    const manager = {
      ...makeManager(),
      promptNewSession: vi.fn(async () => ({ sessionId: 's1', promptError: 'boom' })),
    };

    expect(await run(manager, '修一下')).toBe(`✅ 已开启新会话\n⚠️ 提示词没能发出: boom\n\n${foregroundLinks('s1')}`);
  });

  it('待定设置没落成时随回执说明，不留给下一条消息', async () => {
    const manager = {
      ...makeManager(),
      promptNewSession: vi.fn(async () => ({ sessionId: 's1', settingWarning: '模型没换成 x/y' })),
    };

    expect(await run(manager, '修一下')).toBe(
      `✅ 已开启新会话\n⚠️ 设置没生效: 模型没换成 x/y\n\n${foregroundLinks('s1')}`,
    );
  });

  it('--prompt 按未知参数回绝，不动会话', async () => {
    const manager = makeManager();

    expect(await run(manager, '--prompt 修一下')).toBe('⚠️ 未知参数: --prompt · 用法: /help new');
    expect(manager.remove).not.toHaveBeenCalled();
    expect(manager.promptNewSession).not.toHaveBeenCalled();
  });

  it('带工作区时仍只允许绑定用户', async () => {
    const manager = makeManager();

    const text = await run(manager, '--dir repo 修一下', 'stranger');

    expect(text).toContain('仅限绑定用户可用');
    expect(manager.remove).not.toHaveBeenCalled();
    expect(manager.promptNewSession).not.toHaveBeenCalled();
  });

  it('工作树建不出来时用同一份失败文案', async () => {
    const manager = {
      ...makeManager(),
      promptNewSession: vi.fn(async () => {
        throw new WorktreeError('create', 'fatal: not a git repository', undefined, 'main');
      }),
    };

    const text = await run(manager, '--worktree 修一下');

    expect(text).toContain('没能从 `main` 建工作树');
  });

  it('用法页说明 -- 之后全部当提示词', () => {
    const command = newCommand({ manager: makeManager() as unknown as SessionManager, config, logger });
    expect(command.usage).toContain('`/new <提示词>`');
    expect(command.usage).toContain('`/new -- <提示词>`');
    expect(command.usage).toContain('`--` 之后不再解析参数');
    expect(command.usage).not.toContain('参数位置');
  });
});

describe('/new --dir 参数', () => {
  it('-d 指定工作区，工作区并进首行', async () => {
    const manager = makeManager();

    const text = await run(manager, '-d repo');

    expect(manager.changeChatWorkspace).toHaveBeenCalledWith('c2c', 'user1', 'repo');
    expect(manager.promptNewSession).not.toHaveBeenCalled();
    expect(text).toBe('✅ 已在工作区 repo 开启新会话');
  });

  it('--dir 缺值：报参数错，不动会话', async () => {
    const manager = makeManager();

    expect(await run(manager, '--dir')).toBe('⚠️ --dir 后要跟工作区 · 用法: /help new');
    expect(manager.remove).not.toHaveBeenCalled();
    expect(manager.changeChatWorkspace).not.toHaveBeenCalled();
  });

  it('用法页列出 --dir 写法', () => {
    const command = newCommand({ manager: makeManager() as unknown as SessionManager, config, logger });
    expect(command.usage).toContain('`/new --dir <工作区>`');
    expect(command.usage).toContain('（`-d`）');
  });
});

describe('有会话时的二次确认', () => {
  function makeChannel(offered = true) {
    const list: SessionConfirmRequest[] = [];
    return {
      list,
      offer: vi.fn(async (req: SessionConfirmRequest) => {
        list.push(req);
        return offered;
      }),
      handleInteraction: vi.fn(() => true),
      cancelPending: vi.fn(),
    };
  }

  async function runNew(manager: Record<string, unknown>, raw = ''): Promise<unknown> {
    const command = newCommand({ manager: manager as unknown as SessionManager, config, logger });
    return command.handler(makeCtx(raw, 'user1', 'new'));
  }

  async function runResetCmd(manager: Record<string, unknown>, raw = ''): Promise<unknown> {
    const command = resetCommand({ manager } as unknown as CommandDeps);
    return command.handler(makeCtx(raw, 'user1', 'clear'));
  }

  it('/new 有当前会话时直接开新会话，不发卡片', async () => {
    const channel = makeChannel();
    const manager = { ...makeManager(), currentSessionId: vi.fn(() => 'sess-1'), sessionConfirmChannel: channel };

    expect(await runNew(manager)).toBe('✅ 已开启新会话');
    expect(manager.remove).toHaveBeenCalledWith();
    expect(channel.offer).not.toHaveBeenCalled();
  });

  it('/new --dir <路径> 直接换工作区，不发卡片', async () => {
    const channel = makeChannel();
    const manager = { ...makeManager(), currentSessionId: vi.fn(() => 'sess-1'), sessionConfirmChannel: channel };

    expect(await runNew(manager, '--dir D:\\repo')).toBe('✅ 已在工作区 repo 开启新会话');
    expect(manager.remove).toHaveBeenCalledWith();
    expect(manager.changeChatWorkspace).toHaveBeenCalledWith('c2c', 'user1', 'D:\\repo');
    expect(channel.offer).not.toHaveBeenCalled();
  });

  it('/clear 有当前会话时先发卡片，不直接停会话', async () => {
    const channel = makeChannel();
    const manager = { ...makeResetManager(true), currentSessionId: vi.fn(() => 'sess-1'), sessionConfirmChannel: channel };

    expect(await runResetCmd(manager)).toEqual({ kind: 'noop' });
    expect(manager.resetCurrentSession).not.toHaveBeenCalled();
    expect(channel.list[0]!.action).toBe('reset');

    await expect(channel.list[0]!.run()).resolves.toBe('✅ 已停止当前会话，并开启新会话');
    expect(manager.resetCurrentSession).toHaveBeenCalledWith();
  });

  it('/clear all 没有当前会话但有已获取会话时也要确认', async () => {
    const channel = makeChannel();
    const manager = { ...makeResetManager(true, 2), size: 2, sessionConfirmChannel: channel };

    expect(await runResetCmd(manager, 'all')).toEqual({ kind: 'noop' });
    expect(manager.resetAllSessions).not.toHaveBeenCalled();
    expect(channel.list[0]!.action).toBe('reset-all');
    expect(channel.list[0]!.currentId).toBeUndefined();
  });

  it('/clear all 一个会话都没有时直接执行', async () => {
    const channel = makeChannel();
    const manager = { ...makeResetManager(true, 0), size: 0, sessionConfirmChannel: channel };

    expect(await runResetCmd(manager, 'all')).toBe('✅ 已开启新会话');
    expect(channel.offer).not.toHaveBeenCalled();
    expect(manager.resetAllSessions).toHaveBeenCalledWith();
  });

  it('卡片发不出去时放弃动作，不退回直接执行', async () => {
    const channel = makeChannel(false);
    const manager = { ...makeResetManager(true), currentSessionId: vi.fn(() => 'sess-1'), sessionConfirmChannel: channel };

    expect(await runResetCmd(manager)).toBe('⚠️ 确认卡片没能发出');
    expect(manager.resetCurrentSession).not.toHaveBeenCalled();
  });

  it('/new --dir <路径> 解析失败时不动会话', async () => {
    const channel = makeChannel();
    const manager = {
      ...makeManager(),
      currentSessionId: vi.fn(() => 'sess-1'),
      resolveWorkspace: vi.fn(() => ({ ok: false as const, reason: 'missing' as const, path: 'D:\\nope' })),
      sessionConfirmChannel: channel,
    };

    const text = await runNew(manager, '--dir D:\\nope');

    expect(String(text)).toContain('路径不存在或不是目录');
    expect(channel.offer).not.toHaveBeenCalled();
    expect(manager.remove).not.toHaveBeenCalled();
  });
});

describe('/compact 缺少 preset 压缩能力', () => {
  it('只回一行，不点名具体 preset', async () => {
    const manager = {
      getOrCreate: vi.fn(async () => ({ agent: { id: 's1' } })),
      runHostCommand: vi.fn(async () => ({ kind: 'unsupported' as const })),
    };
    const command = compactCommand({ manager } as unknown as CommandDeps);
    const result = await command.handler(makeCtx('', 'user1', 'compact'));

    expect(result).toBe('⚠️ 当前 preset 没有压缩能力');
  });
});

describe('/new --background', () => {
  it('另开一条会话发提示词，不切走当前会话', async () => {
    const manager = makeManager();

    const text = await run(manager, '-b 修一下');

    expect(manager.startBackgroundSession).toHaveBeenCalledWith({
      directory: 'D:\\repo',
      worktree: false,
      team: false,
      prompt: '修一下',
      scope: 'c2c',
      peerId: 'user1',
      senderId: 'user1',
      replyTarget: { scope: 'c2c', targetId: 'user1' },
    });
    // 当前会话与它的工作区都不动
    expect(manager.remove).not.toHaveBeenCalled();
    expect(manager.changeChatWorkspace).not.toHaveBeenCalled();
    expect(manager.setPendingWorktree).not.toHaveBeenCalled();
    expect(manager.promptNewSession).not.toHaveBeenCalled();
    expect(text.split('\n')[0]).toBe('✅ 已在后台开启会话');
    expect(text).toBe('✅ 已在后台开启会话\n\n' + BACKGROUND_LINKS);
    // 后台会话不切走当前指针，但 /status #短id 能直接看它
    expect(text).toContain(sessionStatusLink('session-abcdef123'));
  });

  it('--team 在后台也开团队，回执不提团队模式', async () => {
    const manager = makeManager();

    const text = await run(manager, '-bt 修一下');

    expect(manager.startBackgroundSession).toHaveBeenCalledWith(expect.objectContaining({ team: true }));
    expect(manager.setPendingTeam).not.toHaveBeenCalled();
    expect(text).toBe('✅ 已在后台开启会话\n\n' + BACKGROUND_LINKS);
  });

  it('--dir 指定目录时在那一处开会话，工作区并进首行', async () => {
    const manager = makeManager();

    const text = await run(manager, '-b --dir repo 修一下');

    expect(manager.startBackgroundSession).toHaveBeenCalledWith(expect.objectContaining({ directory: 'D:\\repo', prompt: '修一下' }));
    expect(text).toBe('✅ 已在工作区 repo 开启后台会话\n\n' + BACKGROUND_LINKS);
  });

  it('--worktree 的建树回执并进首行，后台会话不贴短 id', async () => {
    const manager = {
      ...makeManager(),
      startBackgroundSession: vi.fn(async () => ({
        sessionId: 'session-abcdef123',
        worktreeReceipt: { baseCommit: '6b1f02c0ffee', parent: 'main' },
      })),
    };

    const text = await run(manager, '-b -w 修一下');

    expect(manager.startBackgroundSession).toHaveBeenCalledWith(expect.objectContaining({ worktree: true }));
    // 后台会话靠 `/sessions` 找；没有 --dir 时工作区取当前会话的
    expect(text).toBe(`✅ 已在工作区 repo 开启后台会话（从 \`main\` 拉出新工作树）\n\n` + BACKGROUND_LINKS);
    expect(text).toContain(sessionStatusLink('session-abcdef123'));
  });

  it('--dir 与 --worktree 在后台也把工作区融进同一句', async () => {
    const manager = {
      ...makeManager(),
      startBackgroundSession: vi.fn(async () => ({
        sessionId: 'session-abcdef123',
        worktreeReceipt: { baseCommit: '6b1f02c0ffee', parent: 'main' },
      })),
    };

    const text = await run(manager, '--background --dir repo --worktree 查一下');

    expect(text).toBe(`✅ 已在工作区 repo 开启后台会话（从 \`main\` 拉出新工作树）\n\n` + BACKGROUND_LINKS);
  });

  it('提示词没发出去时后台会话照常回执，另起一行说明', async () => {
    const manager = {
      ...makeManager(),
      startBackgroundSession: vi.fn(async () => ({
        sessionId: 'session-abcdef123',
        promptError: 'boom',
      })),
    };

    expect(await run(manager, '-b 修一下')).toBe(
      `✅ 已在后台开启会话\n⚠️ 提示词没能发出: boom\n\n${BACKGROUND_LINKS}`,
    );
  });

  it('待定设置没落成时后台回执也说明', async () => {
    const manager = {
      ...makeManager(),
      startBackgroundSession: vi.fn(async () => ({
        sessionId: 'session-abcdef123',
        settingWarning: '权限没换成 auto',
      })),
    };

    expect(await run(manager, '-b 修一下')).toBe(
      `✅ 已在后台开启会话\n⚠️ 设置没生效: 权限没换成 auto\n\n${BACKGROUND_LINKS}`,
    );
  });

  it('没给提示词就回绝，不动会话', async () => {
    const manager = makeManager();

    expect(await run(manager, '-b')).toBe('⚠️ --background 需要提示词 · 用法: /help new');
    expect(manager.startBackgroundSession).not.toHaveBeenCalled();
    expect(manager.remove).not.toHaveBeenCalled();
  });

  it('带 --dir 仍只允许绑定用户', async () => {
    const manager = makeManager();

    const text = await run(manager, '-b --dir repo 修一下', 'stranger');

    expect(text).toContain('仅限绑定用户可用');
    expect(manager.startBackgroundSession).not.toHaveBeenCalled();
    expect(manager.remove).not.toHaveBeenCalled();
  });

  it('拿不到当前工作区时提示用 --dir', async () => {
    const manager = { ...makeManager(), chatWorkspaceInfo: vi.fn(async () => undefined) };

    expect(await run(manager, '-b 修一下')).toBe('⚠️ 拿不到当前工作区 · 用 `/new --dir` 指定一个目录');
    expect(manager.startBackgroundSession).not.toHaveBeenCalled();
  });

  it('工作树建不出来时用同一份失败文案', async () => {
    const manager = {
      ...makeManager(),
      startBackgroundSession: vi.fn(async () => {
        throw new WorktreeError('create', 'fatal: not a git repository', undefined, 'main');
      }),
    };

    const text = await run(manager, '-b -w 修一下');

    expect(text).toContain('没能从 `main` 建工作树');
  });

  it('用法页列出 --background', () => {
    const command = newCommand({ manager: makeManager() as unknown as SessionManager, config, logger });
    expect(command.usage).toContain('`/new --background <提示词>`');
    expect(command.usage).toContain('（`-b`）');
  });
});

describe('/new 带引用', () => {
  const QUOTE: InboundQuoteState = { source: 'msg_elements', text: '被引用的原文' };

  it('提示词与引用一起作为新会话首条消息', async () => {
    const manager = makeManager();

    const text = await run(manager, '修一下', 'user1', QUOTE);

    expect(manager.promptNewSession).toHaveBeenCalledWith(
      'c2c',
      'user1',
      'user1',
      '[Quoted message begins]\n被引用的原文\n[Quoted message ends]\n[Current message]\n修一下',
      { scope: 'c2c', targetId: 'user1' },
    );
    expect(text).toBe(`✅ 已开启新会话\n\n${foregroundLinks('s1')}`);
  });

  it('只有引用没有提示词时，照样立刻开会话，首条只有引用', async () => {
    const manager = makeManager();

    const text = await run(manager, '', 'user1', QUOTE);

    expect(manager.promptNewSession).toHaveBeenCalledWith(
      'c2c',
      'user1',
      'user1',
      '[Quoted message begins]\n被引用的原文\n[Quoted message ends]',
      { scope: 'c2c', targetId: 'user1' },
    );
    // 旧会话照样只清指针，不 cancel
    expect(manager.remove).toHaveBeenCalledTimes(1);
    expect(manager.remove.mock.invocationCallOrder[0])
      .toBeLessThan(manager.promptNewSession.mock.invocationCallOrder[0]);
    expect(text).toBe(`✅ 已开启新会话\n\n${foregroundLinks('s1')}`);
  });

  it('引用取不到时什么都不动', async () => {
    const manager = makeManager();

    const text = await run(manager, '修一下', 'user1', { source: 'none' });

    expect(text).toBe('❌ 引用内容取不到，没有执行');
    expect(manager.remove).not.toHaveBeenCalled();
    expect(manager.promptNewSession).not.toHaveBeenCalled();
  });

  it('--background 允许只有引用', async () => {
    const manager = makeManager();

    const text = await run(manager, '-b', 'user1', QUOTE);

    expect(manager.startBackgroundSession).toHaveBeenCalledWith(expect.objectContaining({
      prompt: '[Quoted message begins]\n被引用的原文\n[Quoted message ends]',
    }));
    expect(text.split('\n')[0]).toBe('✅ 已在后台开启会话');
    expect(text).not.toContain('已带上引用');
  });

  it('后台带提示词时引用拼在前面', async () => {
    const manager = makeManager();

    await run(manager, '-b 修一下', 'user1', QUOTE);

    expect(manager.startBackgroundSession).toHaveBeenCalledWith(expect.objectContaining({
      prompt: '[Quoted message begins]\n被引用的原文\n[Quoted message ends]\n[Current message]\n修一下',
    }));
  });

  it('没有引用时行为不变：日志里没有引用标记', async () => {
    const manager = makeManager();

    const text = await run(manager, '修一下');

    expect(manager.promptNewSession).toHaveBeenCalledWith(
      'c2c', 'user1', 'user1', '修一下', { scope: 'c2c', targetId: 'user1' },
    );
    expect(text).toBe(`✅ 已开启新会话\n\n${foregroundLinks('s1')}`);
  });

  it('命令声明接受引用', () => {
    const command = newCommand({ manager: makeManager() as unknown as SessionManager, config, logger });
    expect(command.acceptsQuote).toBe(true);
  });
});
