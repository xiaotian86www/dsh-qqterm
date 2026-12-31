/**
 * /run 命令：取参、根目录来源与结果渲染
 *
 * 执行面（src/shell/local-exec.ts）用假的 runLocalCommand，不真起进程；shell 层走
 * createShellPort 真实实现，根目录由 process.cwd() 决定。不碰真实 ~/.dsh。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandDeps, CommandContext } from '../../../src/features/commands/types.ts';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { SessionManager } from '../../../src/features/session/index.ts';
import type { Logger } from '../../../src/types.ts';
import { buildCommandRegistry } from '../../../src/features/commands/index.ts';
import { displayArg, parseRunArgs, runCommand } from '../../../src/features/commands/run.ts';
import { usageHint } from '../../../src/features/commands/args.ts';
import { createShellPort } from '../../../src/shell/local-shell.ts';
import {
  buildShellArgv,
  runLocalCommand,
  shellSpecOf,
  startDetachedCommand,
  type LocalExecResult,
} from '../../../src/shell/local-exec.ts';

const state = vi.hoisted(() => ({ sent: [] as string[] }));

const sendText = async (content: string, _ttlMs?: number): Promise<void> => {
  state.sent.push(content);
};

// 只换掉真正起进程的那一步：execRoot / shellSpecOf 仍是真实现
vi.mock('../../../src/shell/local-exec.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shell/local-exec.ts')>();
  return { ...actual, runLocalCommand: vi.fn(), startDetachedCommand: vi.fn() };
});

const spawn = vi.mocked(runLocalCommand);
const startDetached = vi.mocked(startDetachedCommand);
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

let root = '';
let cwdSpy: ReturnType<typeof vi.spyOn>;

/** 命令的根目录就是宿主进程当前目录（与会话无关） */
function makeConfig(): QQTermConfig {
  return ConfigSchema({
    appId: 'app',
    appSecret: 'secret',
    access: { owner: 'user1' },
  } as QQTermConfig);
}

function resultOf(patch: Partial<LocalExecResult> = {}): LocalExecResult {
  return {
    exitCode: 0,
    timedOut: false,
    stdout: { text: '', truncated: false },
    stderr: { text: '', truncated: false },
    ...patch,
  };
}

function makeCtx(raw: string, senderId = 'user1'): CommandContext {
  return { name: '', raw, text: '', senderId };
}

/** 跑一次命令，返回回执文本与交给执行面的入参 */
async function run(
  raw = '"echo hi"',
  manager?: SessionManager,
): Promise<{ text: string; request: Record<string, unknown> | undefined }> {
  state.sent.length = 0;
  spawn.mockClear();
  startDetached.mockClear();
  const command = runCommand({
    shell: createShellPort(makeConfig()),
    logger,
    sendText,
    ...(manager === undefined ? {} : { manager }),
  } as Parameters<typeof runCommand>[0]);
  const result = await command.handler(makeCtx(raw));
  return {
    text: typeof result === 'string' ? result : (state.sent.at(-1) ?? ''),
    request: spawn.mock.calls.at(-1)?.[1] as Record<string, unknown> | undefined,
  };
}

function sessionManager(directory: string | undefined, resolved = true): SessionManager {
  return {
    resolveSessionTarget: vi.fn(async (raw: string) => resolved
      ? { ok: true as const, target: { sessionId: 'session-04de1556-abcd', title: '修登录' } }
      : { ok: false as const, error: `没有匹配的会话: ${raw}` }),
    directoryForSession: vi.fn(async () => directory),
  } as unknown as SessionManager;
}

/** 回执里「最终真正执行的命令」那一行 */
function invokedOf(command: string): string {
  const shell = shellSpecOf(makeConfig());
  // 与回执同一个显示规则：POSIX shell 的 -c 载荷不带引号，展示时才括起来
  return [shell.file, ...buildShellArgv(shell, command)].map(displayArg).join(' ');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qqterm-run-'));
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root);
  spawn.mockReset();
  spawn.mockResolvedValue(resultOf());
  startDetached.mockReset();
  startDetached.mockResolvedValue({ pid: 4321, logFile: '/tmp/qqterm-run.log' });
  vi.mocked(logger.warn).mockClear();
  state.sent.length = 0;
});

afterEach(() => {
  cwdSpy.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

describe('/run 命令声明', () => {
  it('只允许私聊，且要求白名单', () => {
    const command = runCommand({ shell: createShellPort(makeConfig()), logger, sendText });
    expect(command.name).toBe('run');
    expect(command.authorized).toBeUndefined();
  });
});

describe('/run 注册条件', () => {
  it('不依赖宿主能力：没有 shell 服务也照常注册', () => {
    /** 只要属性够读，不关心真实行为 */
    const stubManager = new Proxy({}, { get: () => vi.fn() }) as unknown as SessionManager;
    const deps: CommandDeps = { manager: stubManager, shell: createShellPort(makeConfig()), gitSummaryMaxFiles: 20, logger };
    expect(buildCommandRegistry(deps).all.map((command) => command.name)).toContain('run');
  });
});

describe('/run 执行', () => {
  it('成功：首行给退出码与耗时，正文给命令、目录与输出', async () => {
    spawn.mockResolvedValue(resultOf({ stdout: { text: 'hello\nworld\n', truncated: false } }));
    const { text, request } = await run('"echo hello"');

    expect(text.startsWith('✅ 执行完成 · 退出码 0 · ')).toBe(true);
    // 命令与 shell 合成一条：这行就是最终真正执行的命令
    expect(text).toContain('**命令**: `' + invokedOf('echo hello') + '`');
    expect(text).toContain(`**目录**: \`${root}\``);
    expect(text).not.toContain('**Shell**');
    expect(text).toContain('```text');
    expect(text).toContain('hello\nworld');
    expect(text).not.toContain('**stderr**');
    expect(request).toMatchObject({ command: 'echo hello', cwd: root, timeoutMs: 120_000 });
  });

  it('引号里的整条命令原样交给 shell：管道与 && 不被拆开', async () => {
    const { text, request } = await run('"echo a b && ls | wc -l"');

    expect(request).toMatchObject({ command: 'echo a b && ls | wc -l' });
    expect(text).toContain(invokedOf('echo a b && ls | wc -l'));
  });

  it('单引号包住的命令可带双引号，整段仍是命令的一部分', async () => {
    const { request } = await run("'echo \"a b\"'");

    expect(request).toMatchObject({ command: 'echo "a b"' });
  });

  it('多给一个词按参数格式错误回绝，不执行也不拼回字符串', async () => {
    const { text } = await run('echo hello');

    expect(text).toContain('只能给一条命令');
    expect(text).toContain(usageHint('run'));
    expect(spawn).not.toHaveBeenCalled();
  });

  it('失败：退出码非 0，stderr 单独标注', async () => {
    spawn.mockResolvedValue(resultOf({ exitCode: 2, stderr: { text: 'boom\n', truncated: false } }));
    const { text } = await run('"false"');

    expect(text.startsWith('❌ 执行失败 · 退出码 2 · ')).toBe(true);
    expect(text).toContain('**stderr**:');
    expect(text).toContain('boom');
  });

  it('超时：按请求的超时时间标注已中止', async () => {
    spawn.mockResolvedValue(resultOf({ timedOut: true, exitCode: null }));
    const { text } = await run('--timeout 5 "sleep 100"');

    expect(text.startsWith('❌ 执行超时 · 已中止 · 5.0s')).toBe(true);
  });

  it('没有输出时写明', async () => {
    const { text } = await run('"true"');
    expect(text).toContain('（没有输出）');
  });

  it('超长输出只扣中间：头 1000、尾 2000，省略号单独占一行', async () => {
    spawn.mockResolvedValue(resultOf({ stdout: { text: 'a'.repeat(4_000), truncated: false } }));
    const { text } = await run('"true"');

    expect(text).toContain('a'.repeat(1_000) + '\n…\n' + 'a'.repeat(2_000));
    expect(text).not.toContain('a'.repeat(2_001));
    expect(text).not.toContain('已截断');
  });

  it('输出里的 ANSI 转义在显示前去掉', async () => {
    spawn.mockResolvedValue(resultOf({ stdout: { text: '\u001B[31mFAIL\u001B[0m 明细\n', truncated: false } }));
    const { text } = await run('"true"');

    expect(text).toContain('FAIL 明细');
    expect(text).not.toContain('\u001B');
  });

  it('执行面标记 truncated 时展示仍只按命令层上限裁剪一次', async () => {
    spawn.mockResolvedValue(resultOf({ stdout: { text: 'a'.repeat(4_000), truncated: true } }));
    const { text } = await run('"true"');

    expect(text).toContain('a'.repeat(1_000) + '\n…\n' + 'a'.repeat(2_000));
    expect(text.match(/\n…\n/g)).toHaveLength(1);
  });

  it('起不了进程时如实说失败并 warn', async () => {
    spawn.mockRejectedValue(new Error('spawn EPERM'));
    const { text } = await run('"ls"');

    expect(text).toContain('❌ 执行失败: spawn EPERM');
    expect(logger.warn).toHaveBeenCalled();
  });

  it('--timeout 改超时并传给执行面', async () => {
    const { request } = await run('--timeout 30 "npm test"');

    expect(request).toMatchObject({ command: 'npm test', timeoutMs: 30_000 });
  });

  it('--background 立即返回启动结果，写明已在后台启动、给 PID 与可点击的日志入口，不等待命令输出', async () => {
    startDetached.mockResolvedValue({ pid: 4321, logFile: '/tmp/qqterm-run.log' });
    const { text } = await run('--background -- echo hi');

    expect(text).toBe([
      '✅ 已在后台启动 · PID 4321',
      `**命令**: \`${invokedOf('echo hi')}\``,
      `**目录**: \`${root}\``,
      '**日志**: <qqbot-cmd-input text="/get /tmp/qqterm-run.log" show="/tmp/qqterm-run.log"/>',
    ].join('\n'));
    expect(spawn).not.toHaveBeenCalled();
    expect(startDetached).toHaveBeenCalledWith(
      shellSpecOf(makeConfig()),
      expect.objectContaining({ command: 'echo hi', cwd: root }),
    );
  });

  it('--background 起不了进程时如实说失败并 warn', async () => {
    startDetached.mockRejectedValue(new Error('spawn EPERM'));
    const { text } = await run('-b -- ls');

    expect(text).toContain('❌ 执行失败: spawn EPERM');
    expect(logger.warn).toHaveBeenCalled();
  });

  it('命令写在 -- 之后：整段原样交给 shell，- 开头的参数也不当参数', async () => {
    const { request } = await run('-- ls -la');

    expect(request).toMatchObject({ command: 'ls -la' });
  });

  it('-- 之后整段是命令：管道与 && 不用再包一层引号', async () => {
    const { request } = await run('-- echo "a b" && ls | wc -l');

    expect(request).toMatchObject({ command: 'echo "a b" && ls | wc -l' });
  });

  it('命令前写错参数时不执行，回未知参数', async () => {
    const { text } = await run('--nope "ls"');

    expect(text).toContain('未知参数: --nope');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('没加引号的 - 开头命令按参数识别，报未知参数', async () => {
    const { text } = await run('-la');

    expect(text).toContain('未知参数: -la');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('渲染里的命令由配置那把 shell 拼出来，没有额外的沙箱行', async () => {
    const config = makeConfig();
    state.sent.length = 0;
    const command = runCommand({ shell: createShellPort(config), logger, sendText });
    const result = await command.handler(makeCtx('"true"'));
    const text = typeof result === 'string' ? result : state.sent.at(-1) ?? '';
    expect(text).toContain(invokedOf('true'));
    expect(text).not.toContain('**沙箱**');
  });
});

describe('/run 指定会话', () => {
  it('按会话的工作目录执行，回执给出实际目录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqterm-run-session-'));
    try {
      const manager = sessionManager(dir);
      const { text, request } = await run('s:04de1556 --timeout 30 -- echo hi', manager);
      expect(request).toMatchObject({ command: 'echo hi', cwd: dir, timeoutMs: 30_000 });
      expect(text).toContain(`**目录**: \`${dir}\``);
      expect(manager.resolveSessionTarget).toHaveBeenCalledWith('s:04de1556');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('找不到会话或读不到工作目录时不执行', async () => {
    const missing = await run('s:99999999 "echo hi"', sessionManager(root, false));
    expect(missing.text).toContain('⚠️ 没有匹配的会话');
    const gone = await run('s:04de1556 "echo hi"', sessionManager(undefined));
    expect(gone.text).toBe('⚠️ 读不到这个会话的工作目录: 「修登录」 · `s:04de1556`');
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('parseRunArgs', () => {
  function rejectText(raw: string): string {
    const parsed = parseRunArgs(raw);
    expect(parsed.ok).toBe(false);
    return (parsed as { text: string }).text;
  }

  it('整条命令是一个位置参数，默认 120 秒', () => {
    expect(parseRunArgs('"ls -la"')).toEqual({
      ok: true,
      request: { command: 'ls -la', timeoutMs: 120_000 },
    });
  });

  it('一个词不加引号也行', () => {
    expect(parseRunArgs('dir')).toEqual({ ok: true, request: { command: 'dir', timeoutMs: 120_000 } });
  });

  it('多出来的词按参数格式错误回绝，不重拼', () => {
    expect(rejectText('ls foo')).toContain('只能给一条命令');
    expect(rejectText('echo "a b"')).toContain('只能给一条命令');
  });

  it('--timeout 的几种写法都认，且不留在命令里', () => {
    for (const raw of ['--timeout=30 "npm test"', '--timeout 30 "npm test"', '-t 30 "npm test"']) {
      expect(parseRunArgs(raw)).toEqual({
        ok: true,
        request: { command: 'npm test', timeoutMs: 30_000 },
      });
    }
  });

  it('命令里的 --timeout 属于命令本身：整段用引号包住即可', () => {
    expect(parseRunArgs('"ls --timeout 30"')).toEqual({
      ok: true,
      request: { command: 'ls --timeout 30', timeoutMs: 120_000 },
    });
  });

  it('-- 之后整段是命令：多词、管道、- 开头的参数都原样', () => {
    expect(parseRunArgs('-- -la')).toEqual({ ok: true, request: { command: '-la', timeoutMs: 120_000 } });
    expect(parseRunArgs('-- echo hi')).toEqual({ ok: true, request: { command: 'echo hi', timeoutMs: 120_000 } });
    expect(parseRunArgs('-- ls -la | sort')).toEqual({
      ok: true,
      request: { command: 'ls -la | sort', timeoutMs: 120_000 },
    });
    expect(parseRunArgs('--timeout 30 -- npm test -- --watch')).toEqual({
      ok: true,
      request: { command: 'npm test -- --watch', timeoutMs: 30_000 },
    });
  });

  it('-- 之后整段被一对引号包住时去掉这对引号，中间的引号原样', () => {
    expect(parseRunArgs('--timeout 30 -- "npm test"')).toEqual({
      ok: true,
      request: { command: 'npm test', timeoutMs: 30_000 },
    });
    expect(parseRunArgs('-- echo "a b"')).toEqual({
      ok: true,
      request: { command: 'echo "a b"', timeoutMs: 120_000 },
    });
    expect(parseRunArgs('-- "a" "b"')).toEqual({
      ok: true,
      request: { command: '"a" "b"', timeoutMs: 120_000 },
    });
  });

  it('-- 之前再给词是写错，不静默丢弃', () => {
    expect(rejectText('echo hi -- echo there')).toBe(`⚠️ 只能给一条命令 · 有空格就用引号包起来，或写到 -- 之后${usageHint('run')}`);
  });

  it('--background 只启动不等待，命令照常从 -- 之后整段取', () => {
    expect(parseRunArgs('--background -- echo hi | sort')).toEqual({
      ok: true,
      request: { command: 'echo hi | sort', timeoutMs: 120_000, background: true },
    });
    expect(parseRunArgs('-b -- ls -la')).toEqual({
      ok: true,
      request: { command: 'ls -la', timeoutMs: 120_000, background: true },
    });
  });

  it('--background 不能和 --timeout 同时用', () => {
    const text = rejectText('--background --timeout 30 -- npm test');
    expect(text).toContain('--background 不能和 --timeout 同时用');
    expect(text).toContain(usageHint('run'));
  });

  it('命令里的 --background 属于命令本身：整段用引号或 -- 保留', () => {
    expect(parseRunArgs('"ls --background"')).toEqual({
      ok: true,
      request: { command: 'ls --background', timeoutMs: 120_000 },
    });
    expect(parseRunArgs('-- echo --background')).toEqual({
      ok: true,
      request: { command: 'echo --background', timeoutMs: 120_000 },
    });
  });

  it('-- 之后为空回缺命令', () => {
    expect(rejectText('-- ')).toContain('缺少要执行的命令');
    expect(rejectText('--timeout 30 --')).toContain('缺少要执行的命令');
  });

  it('命令前认不出的参数回未知参数', () => {
    expect(rejectText('--nope "ls"')).toContain('未知参数: --nope');
    expect(rejectText('-la')).toContain('未知参数: -la');
  });

  it('空命令回用法', () => {
    expect(rejectText('')).toContain('缺少要执行的命令');
    expect(rejectText('   ')).toContain('缺少要执行的命令');
    expect(rejectText('--')).toContain('缺少要执行的命令');
  });

  it('秒数不对时回取值范围', () => {
    expect(rejectText('--timeout abc "ls"')).toContain('1–600');
    expect(rejectText('--timeout 0 "ls"')).toContain('1–600');
    expect(rejectText('--timeout 601 "ls"')).toContain('1–600');
  });

  it('缺秒数回用法，只有开关没命令另说', () => {
    expect(rejectText('--timeout')).toContain('要跟秒数');
    expect(rejectText('--timeout=')).toContain('要跟秒数');
    expect(rejectText('--timeout 30')).toContain('缺少要执行的命令');
  });

  it('最长 600 秒可用', () => {
    expect(parseRunArgs('--timeout 600 dir')).toEqual({
      ok: true,
      request: { command: 'dir', timeoutMs: 600_000 },
    });
  });

  it('最前面的 s:<会话> 进 session，后续参数与命令照常解析', () => {
    expect(parseRunArgs('s:04de1556 --timeout 30 -- echo hi')).toEqual({
      ok: true,
      request: { command: 'echo hi', timeoutMs: 30_000, session: 's:04de1556' },
    });
    expect(parseRunArgs('s:04de1556 "npm test"')).toEqual({
      ok: true,
      request: { command: 'npm test', timeoutMs: 120_000, session: 's:04de1556' },
    });
  });

  it('只有会话目标没有命令时回缺命令', () => {
    expect(rejectText('s:04de1556')).toContain('缺少要执行的命令');
    expect(rejectText('s:04de1556 --timeout 30')).toContain('缺少要执行的命令');
  });
});
