/**
 * 轮末改动回执的渲染：头部、每行的 /diff 与 /get 链接、删除与重命名、超限。
 */
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { renderGitSummary } from '../../../src/features/commands/git-summary.ts';
import type { ChangedFile } from '../../../src/features/commands/git-status.ts';

const root = 'D:/repo';

function file(path: string, extra: Partial<ChangedFile> = {}): ChangedFile {
  return { path, untracked: false, deleted: false, index: ' ', worktree: 'M', ...extra };
}

function render(files: ChangedFile[], maxFiles = 20, exists = true): string | undefined {
  return renderGitSummary({ root, files }, { maxFiles, isFile: () => exists });
}

describe('renderGitSummary', () => {
  it('没有改动不发消息', () => {
    expect(render([])).toBeUndefined();
  });

  it('行首字母标变化类型，路径链到 /diff，可发送的文件旁再加「完整文件」', () => {
    const text = render([file('src/transport/outbound.ts')]) ?? '';
    expect(text).toContain('📝 1 个文件有改动');
    expect(text).toMatch(/^M <qqbot-cmd-input/m);
    expect(text).toContain('show="src/transport/outbound.ts"');
    expect(text).toContain(`text="/diff ${join(root, 'src/transport/outbound.ts')}"`);
    expect(text).toContain('show="完整文件"');
    expect(text).toContain(`text="/get ${join(root, 'src/transport/outbound.ts')}"`);
  });

  it('新增的文件行首是 A', () => {
    const text = render([file('new.ts', { untracked: true, index: '?', worktree: '?' })]) ?? '';
    expect(text).toMatch(/^A <qqbot-cmd-input/m);
    expect(text).toContain('new.ts');
    expect(text).toContain('完整文件');
  });

  it('删除的文件行首是 D，只给 /diff，不给 /get', () => {
    const text = render([file('docs/old.md', { deleted: true, worktree: 'D' })]) ?? '';
    expect(text).toMatch(/^D <qqbot-cmd-input/m);
    expect(text).toContain('show="docs/old.md"');
    expect(text).not.toContain('完整文件');
  });

  it('重命名行首是 R，只列新路径并注明原路径', () => {
    const text = render([file('new.ts', { from: 'old.ts', index: 'R' })]) ?? '';
    expect(text).toMatch(/^R <qqbot-cmd-input/m);
    expect(text).toContain('（原 old.ts）');
    expect(text).not.toContain('· old.ts');
  });

  it('按路径排序', () => {
    const text = render([file('b.ts'), file('a.ts')]) ?? '';
    expect(text.indexOf('a.ts')).toBeLessThan(text.indexOf('b.ts'));
  });

  it('超过上限时尾部给出剩余数量', () => {
    const text = render([file('a.ts'), file('b.ts'), file('c.ts')], 1) ?? '';
    expect(text).toContain('· …另有 2 个');
    expect(text).not.toContain('b.ts');
  });

  it('目录（不能发送）不给 /get', () => {
    const text = render([file('assets')], 20, false) ?? '';
    expect(text).not.toContain('完整文件');
  });

  it('指定会话时 /diff 与完整文件都用 s:短id 加相对路径', () => {
    const sessionId = 'session-04de1556-8c54-4b78-93e1-5714e079fca6';
    const repo = 'D:/workspace/projects/dsh-qqbot';
    const text = renderGitSummary({ root: repo, files: [file('src/transport/outbound.ts')] }, {
      maxFiles: 20,
      isFile: () => true,
      session: { id: sessionId, directory: repo },
    }) ?? '';
    expect(text).toContain(`text="/diff s:04de1556 ${join('src', 'transport', 'outbound.ts')}"`);
    expect(text).toContain(`text="/get s:04de1556 ${join('src', 'transport', 'outbound.ts')}"`);
  });

  it('文件在会话工作目录外时，/diff 与完整文件都不带会话', () => {
    const sessionId = 'session-04de1556-8c54-4b78-93e1-5714e079fca6';
    const repo = 'D:/workspace/projects/dsh-qqbot';
    const sessionDir = 'D:/workspace/other';
    const absolute = join(repo, 'src/transport/outbound.ts');
    const text = renderGitSummary({ root: repo, files: [file('src/transport/outbound.ts')] }, {
      maxFiles: 20,
      isFile: () => true,
      session: { id: sessionId, directory: sessionDir },
    }) ?? '';
    expect(text).toContain(`text="/diff ${absolute}"`);
    expect(text).toContain(`text="/get ${absolute}"`);
    expect(text).not.toContain('s:04de1556');
  });

  it('文件路径无法安全相对化时，/diff 与完整文件也不带会话', () => {
    const sessionId = 'session-04de1556-8c54-4b78-93e1-5714e079fca6';
    const repo = 'D:/workspace/projects/dsh-qqbot';
    const absolute = join(repo, "'quoted.ts");
    const text = renderGitSummary({ root: repo, files: [file("'quoted.ts")] }, {
      maxFiles: 20,
      isFile: () => true,
      session: { id: sessionId, directory: repo },
    }) ?? '';
    expect(text).toContain(`text="/diff ${absolute}"`);
    expect(text).toContain(`text="/get ${absolute}"`);
    expect(text).not.toContain('s:04de1556');
  });
});
