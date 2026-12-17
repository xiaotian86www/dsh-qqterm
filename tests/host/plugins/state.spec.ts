/**
 * 插件操作状态描述文案单测（文件读写见 tests/persistence/host-state-store.spec.ts）
 */
import { describe, expect, it } from 'vitest';
import { describePluginOpState } from '../../../src/host/plugins/state.ts';

describe('describePluginOpState', () => {
  const startedAt = Date.now() - 60_000;

  it('无记录返回 undefined', () => {
    expect(describePluginOpState(undefined)).toBeUndefined();
  });

  it('进行中', () => {
    expect(describePluginOpState({ startedAt, action: 'install', target: 'x' })).toContain('🔄');
  });

  it('安装成功', () => {
    const text = describePluginOpState({ startedAt, phase: 'done', action: 'install', target: 'x' });
    expect(text).toContain('✅');
    expect(text).toContain('已安装');
  });

  it('启用 / 停用的状态描述带方向', () => {
    expect(describePluginOpState({ startedAt, action: 'enable', target: 'x' })).toContain('启用中');
    expect(describePluginOpState({ startedAt, action: 'disable', target: 'x' })).toContain('停用中');
    expect(describePluginOpState({ startedAt, phase: 'done', action: 'enable', target: 'x' })).toContain('已启用');
    expect(describePluginOpState({ startedAt, phase: 'done', action: 'disable', target: 'x' })).toContain('已停用');
  });

  it('更新失败', () => {
    const text = describePluginOpState({ startedAt, phase: 'failed', action: 'update', target: 'x' });
    expect(text).toContain('❌');
    expect(text).toContain('更新失败');
  });
});
