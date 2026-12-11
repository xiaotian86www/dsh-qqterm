/**
 * 轮末改动回执的渲染：头部、每行的 /diff 与 /get 链接、删除与重命名、超限。
 */
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { renderGitSummary } from '../../src/transport/git-summary.ts';
import type { ChangedFile } from '../../src/shell/git-status.ts';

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

  it('路径链到 /diff，可发送的文件旁再加「完整文件」', () => {
    const text = render([file('src/transport/outbound.ts')]) ?? '';
    expect(text).toContain('📝 1 个文件有改动');
    expect(text).toContain('src/transport/outbound.ts（修改）');
    expect(text).toContain('· ');
    expect(text).toContain('show="src/transport/outbound.ts（修改）"');
    expect(text).toContain(`text="/diff ${join(root, 'src/transport/outbound.ts')}"`);
    expect(text).toContain('show="完整文件"');
    expect(text).toContain(`text="/get ${join(root, 'src/transport/outbound.ts')}"`);
  });

  it('新增的文件注明新增', () => {
    const text = render([file('new.ts', { untracked: true, index: '?', worktree: '?' })]) ?? '';
    expect(text).toContain('new.ts（新增）');
    expect(text).toContain('完整文件');
  });

  it('删除的文件只给 /diff，不给 /get', () => {
    const text = render([file('docs/old.md', { deleted: true, worktree: 'D' })]) ?? '';
    expect(text).toContain('（已删除）');
    expect(text).not.toContain('完整文件');
  });

  it('重命名只列新路径并注明原路径', () => {
    const text = render([file('new.ts', { from: 'old.ts', index: 'R' })]) ?? '';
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
});
