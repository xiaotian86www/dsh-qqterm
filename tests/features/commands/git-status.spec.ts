/**
 * git 工作区解析：porcelain -z 的条目、重命名、空格路径、仓库根判定。
 *
 * 不跑真实 git：runner 用假实现，只验解析与「失败静默」的边界。
 */
import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import {
  changeKind,
  findRepoRoot,
  parsePorcelainZ,
  readWorktreeState,
} from '../../../src/features/commands/git-status.ts';
import type { GitResult, GitRunner } from '../../../src/features/commands/git-status.ts';

function ok(stdout = ''): GitResult {
  return { code: 0, stdout, stderr: '', timedOut: false, failed: false };
}

function fail(code: number | null = null, stderr = ''): GitResult {
  return { code, stdout: '', stderr, timedOut: false, failed: false };
}

describe('parsePorcelainZ', () => {
  it('拆出索引 / 工作区状态与路径', () => {
    expect(parsePorcelainZ(' M src/a.ts\0?? notes.md\0')).toEqual([
      { path: 'src/a.ts', untracked: false, deleted: false, index: ' ', worktree: 'M' },
      { path: 'notes.md', untracked: true, deleted: false, index: '?', worktree: '?' },
    ]);
  });

  it('重命名把旧路径收进 from，不单独成条', () => {
    expect(parsePorcelainZ('R  new.ts\0old.ts\0')).toEqual([
      { path: 'new.ts', from: 'old.ts', untracked: false, deleted: false, index: 'R', worktree: ' ' },
    ]);
  });

  it('删除标成 deleted', () => {
    expect(parsePorcelainZ(' D gone.ts\0')).toEqual([
      { path: 'gone.ts', untracked: false, deleted: true, index: ' ', worktree: 'D' },
    ]);
  });

  it('路径里的空格原样保留（不 trim）', () => {
    expect(parsePorcelainZ(' M a b.ts \0')[0]?.path).toBe('a b.ts ');
  });
});

describe('changeKind', () => {
  const kind = (entry: string): string => changeKind(parsePorcelainZ(entry)[0]!);

  it('未跟踪与索引新增都算新增', () => {
    expect(kind('?? note.md\0')).toBe('added');
    expect(kind('A  app.ts\0')).toBe('added');
  });

  it('删除按两列的 D', () => {
    expect(kind(' D gone.ts\0')).toBe('deleted');
    expect(kind('D  gone.ts\0')).toBe('deleted');
  });

  it('重命名与内容修改分开', () => {
    expect(kind('R  new.ts\0old.ts\0')).toBe('renamed');
    expect(kind(' M app.ts\0')).toBe('modified');
    expect(kind('MM app.ts\0')).toBe('modified');
  });
});

describe('findRepoRoot', () => {
  it('取 rev-parse 的根并归一化', async () => {
    const git = vi.fn(async () => ok('D:/repo\n')) as unknown as GitRunner;
    await expect(findRepoRoot(git, 'D:/repo/sub')).resolves.toEqual({ root: resolve('D:/repo') });
  });

  it('git 不可用（failed）与不是仓库分开', async () => {
    const missing = vi.fn(async () => ({ ...ok(), failed: true })) as unknown as GitRunner;
    await expect(findRepoRoot(missing, '.')).resolves.toEqual({ error: 'no-git' });
    const notRepo = vi.fn(async () => fail(128, 'not a git repository')) as unknown as GitRunner;
    await expect(findRepoRoot(notRepo, '.')).resolves.toEqual({ error: 'not-repo' });
  });
});

describe('readWorktreeState', () => {
  it('状态命令失败时返回 undefined（整条静默）', async () => {
    const git = vi.fn(async (args: readonly string[]) =>
      args[0] === 'rev-parse' ? ok('D:/repo\n') : fail(1)) as unknown as GitRunner;
    await expect(readWorktreeState(git, 'D:/repo')).resolves.toBeUndefined();
  });

  it('成功时给根与文件清单', async () => {
    const git = vi.fn(async (args: readonly string[]) =>
      args[0] === 'rev-parse' ? ok('D:/repo\n') : ok(' M a.ts\0')) as unknown as GitRunner;
    await expect(readWorktreeState(git, 'D:/repo')).resolves.toEqual({
      root: resolve('D:/repo'),
      files: [{ path: 'a.ts', untracked: false, deleted: false, index: ' ', worktree: 'M' }],
    });
  });
});
