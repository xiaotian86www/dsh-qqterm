/**
 * 热重载状态描述与错误文案单测（文件读写见 tests/persistence/host-state-store.spec.ts）
 */
import { describe, expect, it } from 'vitest';
import { describeReloadState, errorText } from '../../../src/host/reload/state.ts';

describe('describeReloadState', () => {
  const startedAt = Date.now() - 60_000;

  it('无记录返回 undefined', () => {
    expect(describeReloadState(undefined)).toBeUndefined();
  });

  it('成功且无需重启', () => {
    expect(describeReloadState({ phase: 'done', startedAt })).toContain('✅');
  });

  it('成功但需要重启', () => {
    expect(describeReloadState({ phase: 'done', startedAt, restartReason: 'package-moved' })).toContain('⚠️');
  });

  it('失败', () => {
    expect(describeReloadState({ phase: 'failed', startedAt, error: 'boom' })).toContain('❌');
  });

  it('进行中（还没有结论）', () => {
    expect(describeReloadState({ startedAt })).toContain('🔄');
  });
});

describe('errorText', () => {
  it('截断超长错误消息', () => {
    const text = errorText(new Error('x'.repeat(400)), 10);
    expect(text).toBe(`${'x'.repeat(10)}…`);
  });

  it('非 Error 值转成字符串', () => {
    expect(errorText('plain')).toBe('plain');
  });
});
