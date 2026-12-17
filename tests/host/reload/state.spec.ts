/**
 * 热重载状态错误文案单测（文件读写见 tests/persistence/host-state-store.spec.ts；
 * 状态文案渲染见 tests/features/commands/plugin-format.spec.ts）
 */
import { describe, expect, it } from 'vitest';
import { errorText } from '../../../src/host/reload/state.ts';

describe('errorText', () => {
  it('截断超长错误消息', () => {
    const text = errorText(new Error('x'.repeat(400)), 10);
    expect(text).toBe(`${'x'.repeat(10)}…`);
  });

  it('非 Error 值转成字符串', () => {
    expect(errorText('plain')).toBe('plain');
  });
});
