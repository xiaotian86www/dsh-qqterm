import { describe, expect, it } from 'vitest';
import { workspaceReceiptLabel } from '../../../src/features/session/workspace.ts';

describe('workspaceReceiptLabel', () => {
  it('标题在前、短 id 在后并包行内代码', () => {
    expect(workspaceReceiptLabel({ title: 'repo', shortId: 'w:a1b2c3d4', path: '/r' }))
      .toBe('repo · `w:a1b2c3d4`');
  });

  it('置顶回执的标题加引号，截断只作用于标题', () => {
    expect(workspaceReceiptLabel(
      { title: '一个很长很长的工作区标题', shortId: 'w:a1b2c3d4', path: '/r' },
      { quoteTitle: true, titleMax: 6 },
    )).toBe('「一个很长很…」 · `w:a1b2c3d4`');
  });

  it('缺标题只给短 id，缺短 id 只给标题', () => {
    expect(workspaceReceiptLabel({ title: '   ', shortId: 'w:a1b2c3d4', path: '/r' }))
      .toBe('`w:a1b2c3d4`');
    expect(workspaceReceiptLabel({ title: 'repo', path: '/r' }))
      .toBe('repo');
    expect(workspaceReceiptLabel({ title: 'repo', path: '/r' }, { quoteTitle: true }))
      .toBe('「repo」');
  });

  it('标题与短 id 都没有时退回行内代码目录', () => {
    expect(workspaceReceiptLabel({ title: ' ', path: '/r' })).toBe('`/r`');
  });
});
