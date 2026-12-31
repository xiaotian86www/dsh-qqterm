import { describe, expect, it } from 'vitest';
import { renderLifecycleNotice } from '../../src/features/lifecycle-notice.ts';

describe('renderLifecycleNotice', () => {
  it('启动与退出各有一条带插件图标的通知', () => {
    expect(renderLifecycleNotice('started')).toBe('👋 欢迎使用 qqterm');
    expect(renderLifecycleNotice('stopped')).toBe('👋 qqterm 先休息了，回头见');
  });
});
