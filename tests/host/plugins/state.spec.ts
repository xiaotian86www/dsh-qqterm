/**
 * 插件操作状态解析单测（文件读写见 tests/persistence/host-state-store.spec.ts；
 * 状态文案渲染见 tests/features/commands/plugin-format.spec.ts）
 */
import { describe, expect, it } from 'vitest';
import { parsePluginOpState, parsePluginUpdateCache } from '../../../src/host/plugins/state.ts';

describe('parsePluginOpState', () => {
  it('无记录或形状不对时当作没有记录', () => {
    expect(parsePluginOpState(undefined)).toBeUndefined();
    expect(parsePluginOpState(null)).toBeUndefined();
    expect(parsePluginOpState({ action: 'remove' })).toBeUndefined();
    expect(parsePluginOpState({ action: 'install', phase: 'running' })).toBeUndefined();
  });

  it('合法记录补上缺省的字段', () => {
    expect(parsePluginOpState({ action: 'install' })).toEqual({
      action: 'install',
      target: '',
      phase: undefined,
      startedAt: 0,
    });
    expect(parsePluginOpState({ action: 'update', phase: 'done', startedAt: 5, target: 'dsh-x' }))
      .toMatchObject({ action: 'update', phase: 'done', startedAt: 5, target: 'dsh-x' });
  });
});

describe('parsePluginUpdateCache', () => {
  it('无记录或形状不对时当作还没查过', () => {
    expect(parsePluginUpdateCache(undefined)).toBeUndefined();
    expect(parsePluginUpdateCache({ versions: null })).toBeUndefined();
  });

  it('只保留非空版本号，缺省检查时间归零', () => {
    expect(parsePluginUpdateCache({ versions: { 'dsh-a': '1.1.0', 'dsh-b': '', 'dsh-c': 2 } }))
      .toEqual({ checkedAt: 0, versions: { 'dsh-a': '1.1.0' } });
  });
});
