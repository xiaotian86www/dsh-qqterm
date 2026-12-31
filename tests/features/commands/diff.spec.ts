/**
 * /diff：把单文件改动包成一条消息。
 *
 * 假 git 只回放固定输出；文件系统用临时目录（不碰真实仓库与外网）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { Logger } from '../../../src/types.ts';
import type { ShellPort, ShellRunRequest, ShellRunResult } from '../../../src/features/shell-port.ts';
import type { GitResult, GitRunner } from '../../../src/features/commands/git-status.ts';
import type { SessionManager, WorkspaceSession } from '../../../src/features/session/index.ts';
import { diffCommand } from '../../../src/features/commands/diff.ts';
import { matchSessionTarget } from '../../../src/features/session/session-id.ts';
import { createShellPort } from '../../../src/shell/local-shell.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function ok(stdout = ''): GitResult {
  return { code: 0, stdout, stderr: '', timedOut: false, failed: false };
}

function config(): QQTermConfig {
  return ConfigSchema({ appId: 'app', appSecret: 'secret', access: { owner: 'user1' } } as QQTermConfig);
}

function noSessionManager(): SessionManager {
  const manager = {
    currentSessionId: vi.fn(() => undefined),
    listWorkspaceGroups: vi.fn(async () => []),
    resolveSessionTarget: vi.fn(async (raw: string) => {
      const entries = (await manager.listWorkspaceGroups()).flatMap((group) => group.sessions);
      const matched = matchSessionTarget(entries, raw);
      if (!matched.ok) return { ok: false as const, error: matched.error };
      return { ok: true as const, target: { sessionId: matched.entry.id, ...(matched.entry.title === undefined ? {} : { title: matched.entry.title }) } };
    }),
    listAcquiredSessions: vi.fn(() => []),
    fillSessionTitles: vi.fn(async () => undefined),
    sessionTitle: vi.fn(() => undefined),
    directoryForSession: vi.fn(async () => undefined),
  };
  return manager as unknown as SessionManager;
}

function sessionRepoManager(id: string, dir: string): SessionManager {
  const entry = { id, title: '修登录' } as WorkspaceSession;
  const manager = {
    currentSessionId: vi.fn(() => id),
    listWorkspaceGroups: vi.fn(async () => [{
      id: 'ws', title: 'ws', path: dir, missing: false, sessions: [entry],
    }]),
    resolveSessionTarget: vi.fn(async (raw: string) => {
      const entries = (await manager.listWorkspaceGroups()).flatMap((group) => group.sessions);
      const matched = matchSessionTarget(entries, raw);
      if (!matched.ok) return { ok: false as const, error: matched.error };
      return { ok: true as const, target: { sessionId: matched.entry.id, ...(matched.entry.title === undefined ? {} : { title: matched.entry.title }) } };
    }),
    listAcquiredSessions: vi.fn(() => []),
    fillSessionTitles: vi.fn(async () => undefined),
    sessionTitle: vi.fn(() => '修登录'),
    directoryForSession: vi.fn(async () => dir),
  };
  return manager as unknown as SessionManager;
}

function ctx(raw: string): CommandContext {
  return { name: 'diff', raw, text: raw, senderId: 'user1' };
}

interface Repo {
  root: string;
  status: string;
  diff?: string;
  head?: GitResult;
}

function fakeGit(repo: Repo) {
  const spy = vi.fn(async (args: readonly string[]) => {
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return ok(repo.root + '\n');
    if (args[0] === 'status') return ok(repo.status);
    if (args[0] === 'rev-parse' && args[1] === '--verify') return repo.head ?? ok('abc123\n');
    if (args[0] === 'diff') return ok(repo.diff ?? '');
    return ok('');
  });
  return spy as typeof spy & GitRunner;
}

/** 把交给 shell 的 git 命令拆回参数：只用于测试里把假 GitRunner 接在 run 后面 */
function parseGitCommand(command: string): string[] {
  const args: string[] = [];
  let current = '';
  let quoted = false;
  let started = false;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index] ?? '';
    if (ch === '\\') {
      const next = command[index + 1];
      if (quoted && (next === '"' || next === '\\' || next === '$' || next === '`')) {
        current += next ?? '';
        started = true;
        index += 1;
        continue;
      }
      current += ch;
      started = true;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (ch === ' ' && !quoted) {
      if (started) {
        args.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) args.push(current);
  return args.slice(1);
}

function shellFromGit(git: GitRunner): ShellPort {
  const base = createShellPort(config());
  return {
    root: base.root,
    async run(request: ShellRunRequest): Promise<ShellRunResult> {
      const args = parseGitCommand(request.command);
      const result = await git(args, request.cwd);
      if (result.failed) throw new Error('git unavailable');
      return {
        argv: ['git', ...args],
        exitCode: result.code,
        timedOut: result.timedOut,
        stdout: result.stdout,
        stderr: result.stderr,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    },
    async start() {
      throw new Error('not used');
    },
  };
}

let root = '';
let other = '';
let cwdSpy: ReturnType<typeof vi.spyOn>;
let command: ReturnType<typeof diffCommand>;

async function run(git: GitRunner, raw: string, manager = noSessionManager(), maxFiles = 20): Promise<string> {
  const sent: string[] = [];
  command = diffCommand({
    shell: shellFromGit(git),
    gitSummaryMaxFiles: maxFiles,
    logger,
    manager,
    sendText: async (content) => {
      sent.push(String(content));
    },
  });
  const result = await command.handler(ctx(raw));
  return typeof result === 'string' ? result : sent.join('');
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'qqterm-diff-')));
  other = realpathSync(mkdtempSync(join(tmpdir(), 'qqterm-diff-out-')));
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root);
});

afterEach(() => {
  cwdSpy.mockRestore();
  rmSync(root, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

describe('/diff', () => {
  it('已跟踪文件给同形的改动行与 diff 内容，去掉只重复路径的文件头', async () => {
    writeFileSync(join(root, 'app.ts'), 'b\n');
    const git = fakeGit({
      root,
      status: ' M app.ts\0',
      diff: [
        'diff --git a/app.ts b/app.ts',
        'index 1111111..2222222 100644',
        '--- a/app.ts',
        '+++ b/app.ts',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ].join('\n'),
    });
    const text = await run(git, 'app.ts');
    expect(text).toContain('📝 1 个文件有改动');
    expect(text).toMatch(/^M <qqbot-cmd-input/m);
    expect(text).toContain(`text="/diff ${join(root, 'app.ts')}"`);
    expect(text).toContain('show="app.ts"');
    expect(text).toContain('\u0060\u0060\u0060diff');
    expect(text).not.toContain('\u0060\u0060\u0060text');
    expect(text).toContain('+b');
    expect(text).not.toContain('diff --git');
    expect(text).not.toContain('--- a/app.ts');
    expect(text).not.toContain('+++ b/app.ts');
    expect(text).not.toContain('index 1111111');
    expect(text).not.toContain('@@');
  });

  it('未跟踪文件合成新增文件 diff', async () => {
    writeFileSync(join(root, 'note.md'), 'hello\nworld\n');
    const text = await run(fakeGit({ root, status: '?? note.md\0' }), 'note.md');
    expect(text).toMatch(/^A <qqbot-cmd-input/m);
    expect(text).toContain('show="note.md"');
    expect(text).toContain('new file mode 100644');
    expect(text).toContain('+hello');
    expect(text).toContain('+world');
    expect(text).not.toContain('diff --git');
    expect(text).not.toContain('@@');
  });

  it('重命名把旧路径一起交给 git diff', async () => {
    writeFileSync(join(root, 'new.ts'), 'x\n');
    const git = fakeGit({
      root,
      status: 'R  new.ts\0old.ts\0',
      diff: 'diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n',
    });
    const text = await run(git, 'new.ts');
    expect(text).toMatch(/^R <qqbot-cmd-input/m);
    expect(text).toContain('show="new.ts（原 old.ts）"');
    const diffCall = git.mock.calls.find((call) => call[0][0] === 'diff');
    expect(diffCall?.[0]).toContain('new.ts');
    expect(diffCall?.[0]).toContain('old.ts');
  });

  it('已删除的文件仍能看删除 diff', async () => {
    const git = fakeGit({
      root,
      status: ' D gone.ts\0',
      diff: 'diff --git a/gone.ts b/gone.ts\n--- a/gone.ts\n+++ /dev/null\n-old\n',
    });
    const text = await run(git, 'gone.ts');
    expect(text).toMatch(/^D <qqbot-cmd-input/m);
    expect(text).toContain('show="gone.ts"');
    expect(text).not.toContain('完整文件');
    expect(text).toContain('-old');
    expect(text).not.toContain('文件不存在');
  });

  it('仓库里没有、磁盘上也没有：报文件不存在', async () => {
    const text = await run(fakeGit({ root, status: '' }), 'nope.ts');
    expect(text).toBe(`⚠️ 文件不存在: \u0060${join(root, 'nope.ts')}\u0060`);
  });

  it('目录不当文件处理', async () => {
    mkdirSync(join(root, 'docs'));
    const text = await run(fakeGit({ root, status: '' }), 'docs');
    expect(text).toBe(`⚠️ 不是文件: \u0060${join(root, 'docs')}\u0060`);
  });

  it('当前没有会话时给用法', async () => {
    expect(await run(fakeGit({ root, status: '' }), '   '))
      .toBe('⚠️ 当前没有会话');
  });

  it('没有改动不编 diff', async () => {
    writeFileSync(join(root, 'app.ts'), 'a\n');
    const text = await run(fakeGit({ root, status: ' M app.ts\0', diff: '' }), 'app.ts');
    expect(text).toBe('✅ 该文件没有未提交的改动');
  });

  it('不是仓库时说清是哪种失败', async () => {
    writeFileSync(join(root, 'app.ts'), 'a\n');
    const git = vi.fn(async () => ({
      code: 128, stdout: '', stderr: 'not a git repository', timedOut: false, failed: false,
    })) as unknown as GitRunner;
    expect(await run(git, 'app.ts')).toBe('❌ 当前目录不在 Git 仓库内');
  });

  it('没装 git 时与不是仓库分开', async () => {
    writeFileSync(join(root, 'app.ts'), 'a\n');
    const git = vi.fn(async () => ({
      code: null, stdout: '', stderr: '', timedOut: false, failed: true,
    })) as unknown as GitRunner;
    expect(await run(git, 'app.ts')).toBe('❌ 无法执行 git（没找到可用的 git 命令）');
  });

  it('文件在仓库外时回绝', async () => {
    writeFileSync(join(root, 'app.ts'), 'a\n');
    expect(await run(fakeGit({ root: other, status: '' }), 'app.ts')).toBe('❌ 该路径不在 Git 仓库内');
  });

  it('没有第一个 commit 时按空树比', async () => {
    writeFileSync(join(root, 'app.ts'), 'a\n');
    const git = fakeGit({
      root,
      status: 'A  app.ts\0',
      head: { code: 128, stdout: '', stderr: 'ambiguous', timedOut: false, failed: false },
      diff: 'diff --git a/app.ts b/app.ts\n+new\n',
    });
    await run(git, 'app.ts');
    const diffCall = git.mock.calls.find((call) => call[0][0] === 'diff');
    expect(diffCall?.[0]).toContain('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
  });
});

describe('/diff 分页', () => {
  const id = 'session-04de1556-8c54-4b78-93e1-5714e079fca6';

  it('改动清单按每页文件数分页，页脚给上下页入口', async () => {
    const git = fakeGit({
      root,
      status: ' M a.ts\0 M b.ts\0 M c.ts\0',
    });
    const manager = sessionRepoManager(id, root);
    const first = await run(git, '', manager, 2);
    expect(first).toContain('show="a.ts"');
    expect(first).toContain('show="b.ts"');
    expect(first).not.toContain('show="c.ts"');
    expect(first).toContain('text="/diff s:04de1556 2"');
    expect(first).toContain('第 1/2 页');
    expect(first).not.toContain('上一页');

    const second = await run(git, 's:04de1556 2', manager, 2);
    expect(second).toContain('show="c.ts"');
    expect(second).not.toContain('show="a.ts"');
    expect(second).toContain('text="/diff s:04de1556 1"');
    expect(second).toContain('第 2/2 页');
    expect(second).not.toContain('下一页');
  });

  it('单文件改动按 300 行分页，页脚可点下一页', async () => {
    writeFileSync(join(root, 'app.ts'), 'b\n');
    const body = Array.from({ length: 305 }, (_, index) => `+line-${String(index + 1).padStart(3, '0')}`);
    const diff = ['diff --git a/app.ts b/app.ts', '--- a/app.ts', '+++ b/app.ts', '@@ -1 +1 @@', ...body].join('\n');
    const git = fakeGit({ root, status: ' M app.ts\0', diff });

    const first = await run(git, 'app.ts');
    expect(first).toContain('+line-001');
    expect(first).toContain('+line-300');
    expect(first).not.toContain('+line-301');
    expect(first).toContain(`text="/diff ${join(root, 'app.ts')} 2"`);
    expect(first).toContain('第 1/2 页');

    const second = await run(git, 'app.ts 2');
    expect(second).not.toContain('+line-001');
    expect(second).toContain('+line-301');
    expect(second).toContain('+line-305');
    expect(second).toContain('第 2/2 页');
    expect(second).toContain('上一页');
    expect(second).not.toContain('下一页');
  });

  it('越界页码回执与回到第 1 页入口', async () => {
    writeFileSync(join(root, 'app.ts'), 'b\n');
    const diff = ['--- a/app.ts', '+++ b/app.ts', '@@ -1 +1 @@', '-a', '+b'].join('\n');
    const git = fakeGit({ root, status: ' M app.ts\0', diff });
    expect(await run(git, 'app.ts 9')).toContain('第 9 页没有内容（共 1 页）');
    expect(await run(git, 's:04de1556 9', sessionRepoManager(id, root), 2)).toContain('第 9 页没有内容');
  });
});

describe('/diff s:会话 / 当前会话', () => {
  const id = 'session-04de1556-8c54-4b78-93e1-5714e079fca6';

  it('不带参数看当前会话', async () => {
    writeFileSync(join(root, 'app.ts'), 'a\n');
    const text = await run(
      fakeGit({ root, status: ' M app.ts\0' }),
      '',
      sessionRepoManager(id, root),
    );
    expect(text).toContain('📝 「修登录」 · `s:04de1556` · 1 个文件有改动');
  });

  it('单文件回执的路径与完整文件链接都按当前会话带短 id 与相对路径', async () => {
    writeFileSync(join(root, 'app.ts'), 'b\n');
    const git = fakeGit({
      root,
      status: ' M app.ts\0',
      diff: 'diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-a\n+b',
    });
    const text = await run(git, 'app.ts', sessionRepoManager(id, root));
    expect(text).toContain('text="/diff s:04de1556 app.ts"');
    expect(text).toContain('text="/get s:04de1556 app.ts"');
  });

  it('列出指定会话工作区的全部改动，路径与完整文件链接都带该会话', async () => {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'a.ts'), 'a\n');
    writeFileSync(join(root, 'src', 'b.ts'), 'b\n');
    const text = await run(fakeGit({ root, status: ' M src/a.ts\0 M src/b.ts\0' }), 's:04de1556', sessionRepoManager(id, root));

    expect(text).toContain('📝 「修登录」 · `s:04de1556` · 2 个文件有改动');
    expect(text).toContain(`text="/diff s:04de1556 ${join('src', 'a.ts')}"`);
    expect(text).toContain(`text="/get s:04de1556 ${join('src', 'a.ts')}"`);
  });

  it('带会话看单个文件时按该会话工作目录解析相对路径，链接也带会话', async () => {
    mkdirSync(join(other, 'src'));
    writeFileSync(join(other, 'src', 'a.ts'), 'b\n');
    const text = await run(
      fakeGit({
        root: other,
        status: ' M src/a.ts\0',
        diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b',
      }),
      's:04de1556 src/a.ts',
      sessionRepoManager(id, other),
    );
    expect(text).toContain('📝 1 个文件有改动');
    expect(text).toContain(`text="/diff s:04de1556 ${join('src', 'a.ts')}"`);
    expect(text).toContain(`text="/get s:04de1556 ${join('src', 'a.ts')}"`);
    expect(text).toContain('+b');
  });

  it('带会话看工作目录外的文件时，/diff 与完整文件都不带会话', async () => {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'a.ts'), 'b\n');
    const target = join(root, 'src', 'a.ts');
    const text = await run(
      fakeGit({
        root,
        status: ' M src/a.ts\0',
        diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b',
      }),
      `s:04de1556 ${target}`,
      sessionRepoManager(id, other),
    );
    expect(text).toContain(`text="/diff ${target}"`);
    expect(text).toContain(`text="/get ${target}"`);
    expect(text).not.toContain('s:04de1556');
  });

  it('会话工作区没有改动时如实说没有', async () => {
    const text = await run(fakeGit({ root, status: '' }), 's:04de1556', sessionRepoManager(id, root));
    expect(text).toBe('✅ 该会话没有未提交的改动');
  });

  it('找不到会话时按匹配规则回绝', async () => {
    const text = await run(fakeGit({ root, status: '' }), 's:99999999', sessionRepoManager(id, root));
    expect(text).toContain('⚠️ 没有匹配的会话');
  });

  it('读不到会话工作区时不编清单', async () => {
    const text = await run(fakeGit({ root, status: '' }), 's:04de1556', sessionRepoManager(id, join(root, 'gone')));
    expect(text).toBe('⚠️ 读不到这个会话的工作区: 「修登录」 · `s:04de1556`');
  });

  it('没装 git 与不在仓库分开报', async () => {
    const noGit = vi.fn(async () => ({
      code: null, stdout: '', stderr: '', timedOut: false, failed: true,
    })) as unknown as GitRunner;
    expect(await run(noGit, 's:04de1556', sessionRepoManager(id, root)))
      .toBe('❌ 无法执行 git（没找到可用的 git 命令）');

    const notRepo = vi.fn(async () => ({
      code: 128, stdout: '', stderr: 'not a git repository', timedOut: false, failed: false,
    })) as unknown as GitRunner;
    expect(await run(notRepo, 's:04de1556', sessionRepoManager(id, root)))
      .toBe('❌ 该会话的工作区不在 Git 仓库内');
  });
});
