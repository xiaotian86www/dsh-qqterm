/**
 * /diff：把单文件改动包成一条消息。
 *
 * 假 git 只回放固定输出；文件系统用临时目录（不碰真实仓库与外网）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { ConfigSchema, type QQTermConfig } from '../../src/config.ts';
import type { Logger } from '../../src/types.ts';
import type { GitResult, GitRunner } from '../../src/shell/git.ts';
import { diffCommand } from '../../src/commands/diff.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function ok(stdout = ''): GitResult {
  return { code: 0, stdout, stderr: '', timedOut: false, failed: false };
}

function config(): QQTermConfig {
  return ConfigSchema({ appId: 'app', appSecret: 'secret', access: { owner: 'user1' } } as QQTermConfig);
}

function ctx(raw: string): SlashCommandHandlerContext {
  return {
    message: { senderId: 'user1', kind: 'c2c', messageId: 'm1' },
    command: { raw },
    replyTarget: { scope: 'c2c', targetId: 'user1' },
  } as unknown as SlashCommandHandlerContext;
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

let root = '';
let other = '';
let cwdSpy: ReturnType<typeof vi.spyOn>;
let command: ReturnType<typeof diffCommand>;

async function run(git: GitRunner, raw: string): Promise<string> {
  command = diffCommand({ config: config(), logger, git });
  return (await command.handler(ctx(raw))) as string;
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
  it('已跟踪文件给标题与 diff 内容，去掉只重复路径的文件头', async () => {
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
    expect(text).toContain('📝 app.ts');
    expect(text).toContain('\u0060\u0060\u0060diff');
    expect(text).toContain('+b');
    expect(text).not.toContain('diff --git');
    expect(text).not.toContain('--- a/app.ts');
    expect(text).not.toContain('+++ b/app.ts');
    expect(text).not.toContain('index 1111111');
  });

  it('未跟踪文件合成新增文件 diff', async () => {
    writeFileSync(join(root, 'note.md'), 'hello\nworld\n');
    const text = await run(fakeGit({ root, status: '?? note.md\0' }), 'note.md');
    expect(text).toContain('new file mode 100644');
    expect(text).toContain('+hello');
    expect(text).toContain('+world');
    expect(text).not.toContain('diff --git');
  });

  it('重命名把旧路径一起交给 git diff', async () => {
    writeFileSync(join(root, 'new.ts'), 'x\n');
    const git = fakeGit({
      root,
      status: 'R  new.ts\0old.ts\0',
      diff: 'diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n',
    });
    const text = await run(git, 'new.ts');
    expect(text).toContain('📝 new.ts');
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
    expect(text).toContain('📝 gone.ts');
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

  it('缺路径给用法', async () => {
    expect(await run(fakeGit({ root, status: '' }), '   ')).toContain('缺少文件路径');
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
