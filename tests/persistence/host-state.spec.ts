/**
 * 宿主状态文件解析单测（文件读写见 tests/persistence/host-state-store.spec.ts；
 * 状态文案渲染见 tests/features/commands/plugin-format.spec.ts）
 */






/**
 * 宿主状态文件解析单测（文件读写见 tests/persistence/host-state-store.spec.ts；
 * 状态文案渲染见 tests/features/commands/plugin-format.spec.ts）
 */
import { describe, expect, it } from 'vitest';
import {
  parsePluginOpState,
  parsePluginUpdateCache,
  parseReloadState,
} from '../../src/persistence/host-state.ts';

describe('parsePluginOpState', () => {
  it('不是对象时当作没有记录', () => {
    for (const parsed of [undefined, null, 'text', 1, []]) {
      expect(parsePluginOpState(parsed)).toBeUndefined();
    }
  });

  it('必填字段缺失或不符合声明类型时当作没有记录', () => {
    const base = { action: 'install', startedAt: 5, target: 'dsh-x' };
    const cases: unknown[] = [
      { startedAt: 5, target: 'dsh-x' },
      { ...base, action: 'remove' },
      { action: 'install', target: 'dsh-x' },
      { ...base, startedAt: '5' },
      { ...base, startedAt: Number.NaN },
      { ...base, startedAt: Number.POSITIVE_INFINITY },
      { action: 'install', startedAt: 5 },
      { ...base, target: 1 },
    ];
    for (const parsed of cases) expect(parsePluginOpState(parsed)).toBeUndefined();
  });

  it('可选字段类型不对时整份记录不交给上层', () => {
    const base = { action: 'install', startedAt: 5, target: 'dsh-x' };
    const cases: unknown[] = [
      { ...base, phase: 'running' },
      { ...base, phase: null },
      { ...base, notify: false },
      { ...base, pendingBuilds: 'dsh-a' },
      { ...base, pendingBuilds: ['dsh-a', 1] },
      { ...base, rolledBack: 'yes' },
      { ...base, upToDate: 1 },
    ];
    for (const parsed of cases) expect(parsePluginOpState(parsed)).toBeUndefined();
    for (const key of ['name', 'version', 'from', 'to', 'application', 'code', 'error']) {
      expect(parsePluginOpState({ ...base, [key]: 1 })).toBeUndefined();
    }
  });

  it('合法记录保留已声明字段，不带未知字段', () => {
    const state = {
      startedAt: 1_700_000_000_000,
      phase: 'failed',
      action: 'update',
      target: 'dsh-x',
      name: 'dsh-x',
      notify: true,
      version: '1.2.0',
      from: '1.0.0',
      to: '1.2.0',
      application: 'restart-required',
      code: 'build-failed',
      error: '构建失败',
      pendingBuilds: ['dsh-a', 'dsh-b'],
      rolledBack: true,
      upToDate: false,
    };
    expect(parsePluginOpState({ ...state, unknown: 'ignored' })).toStrictEqual(state);
  });

  it('可选字段没写就保持没写，不补默认值', () => {
    const parsed = parsePluginOpState({ action: 'install', startedAt: 5, target: 'dsh-x' });
    expect(parsed).toStrictEqual({ action: 'install', startedAt: 5, target: 'dsh-x' });
    expect(parsed).not.toHaveProperty('phase');
    expect(parsed).not.toHaveProperty('notify');
  });
});

describe('parsePluginUpdateCache', () => {
  it('不是对象或缺少合法检查时间时当作还没查过', () => {
    for (const parsed of [
      undefined, null, 'text', [], {},
      { checkedAt: '昨天', versions: {} },
      { checkedAt: Number.NaN, versions: {} },
      { checkedAt: Number.POSITIVE_INFINITY, versions: {} },
      { versions: {} },
    ]) expect(parsePluginUpdateCache(parsed)).toBeUndefined();
  });

  it('版本表任一项不是非空字符串时整份缓存不交给上层', () => {
    const cases: unknown[] = [
      { checkedAt: 5, versions: null },
      { checkedAt: 5, versions: [] },
      { checkedAt: 5, versions: '1.0.0' },
      { checkedAt: 5, versions: { 'dsh-bad': '' } },
      { checkedAt: 5, versions: { 'dsh-ok': '1.1.0', 'dsh-bad': 2 } },
      { checkedAt: 5, versions: { 'dsh-ok': '1.1.0', 'dsh-bad': null } },
    ];
    for (const parsed of cases) expect(parsePluginUpdateCache(parsed)).toBeUndefined();
  });

  it('合法缓存保留已声明字段，不带未知字段', () => {
    const cache = { checkedAt: 1_700_000_000_000, versions: { 'dsh-a': '2.0.0', 'dsh-b': '1.1.0' } };
    expect(parsePluginUpdateCache({ ...cache, unknown: 'ignored' })).toStrictEqual(cache);
    expect(parsePluginUpdateCache({ checkedAt: 5, versions: {} })).toStrictEqual({ checkedAt: 5, versions: {} });
  });
});

describe('parseReloadState', () => {
  it('不是对象时当作没有记录', () => {
    for (const parsed of [undefined, null, 'text', 1, []]) {
      expect(parseReloadState(parsed)).toBeUndefined();
    }
  });

  it('必填字段缺失或类型不对时当作没有记录', () => {
    for (const parsed of [
      {},
      { phase: 'done' },
      { startedAt: '5' },
      { startedAt: Number.NaN },
      { startedAt: Number.POSITIVE_INFINITY },
    ]) expect(parseReloadState(parsed)).toBeUndefined();
  });

  it('可选字段类型不对时整份记录不交给上层', () => {
    const base = { phase: 'done', startedAt: 5 };
    const cases: unknown[] = [
      { ...base, phase: 'running' },
      { ...base, phase: null },
      { ...base, notify: false },
      { ...base, replaced: null },
      { ...base, replaced: 'dsh-a' },
      { ...base, replaced: ['dsh-a', 1] },
      { ...base, restartReason: 1 },
      { ...base, error: ['boom'] },
    ];
    for (const parsed of cases) expect(parseReloadState(parsed)).toBeUndefined();
  });

  it('合法记录保留已声明字段，不带未知字段', () => {
    const state = {
      phase: 'done',
      startedAt: 1_700_000_000_000,
      notify: true,
      replaced: ['dsh-a', 'dsh-b'],
      restartReason: 'package-moved',
      error: '',
    };
    expect(parseReloadState({ ...state, unknown: 'ignored' })).toStrictEqual(state);
  });

  it('可选字段没写就保持没写，不补默认值', () => {
    const parsed = parseReloadState({ startedAt: 5 });
    expect(parsed).toStrictEqual({ startedAt: 5 });
    expect(parsed).not.toHaveProperty('phase');
    expect(parsed).not.toHaveProperty('notify');
  });
});
