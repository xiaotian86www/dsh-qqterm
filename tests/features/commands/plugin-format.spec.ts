/**
 * 插件命令渲染单测：列表分页 / 更新入口 / 结果文案 / 版本挑选
 */
import { describe, expect, it } from 'vitest';
import {
  renderPluginCheck,
  renderPluginList,
  renderPluginOpStatus,
  renderPluginResult,
  renderReloadResult,
  renderReloadStatus,
} from '../../../src/features/commands/plugin-format.ts';
import type { BundleInfoLike } from '../../../src/host/plugins/types.ts';

function bundle(over: Partial<BundleInfoLike> & { name: string }): BundleInfoLike {
  return {
    official: false,
    installed: true,
    enabled: true,
    update: 'registry',
    removable: true,
    ...over,
  };
}

describe('renderPluginList', () => {
  it('只列已安装的第三方插件，按名字排序', () => {
    const text = renderPluginList([
      bundle({ name: 'dsh-b' }),
      bundle({ name: 'dsh-a', version: '1.0.0' }),
      bundle({ name: 'dsh-official', official: true }),
      bundle({ name: 'dsh-absent', installed: false }),
    ], 1);

    expect(text).toContain('已安装插件（2 个）');
    expect(text.indexOf('dsh-a')).toBeLessThan(text.indexOf('dsh-b'));
    expect(text).not.toContain('dsh-official');
    expect(text).not.toContain('dsh-absent');
  });

  it('只有查到新版本的行才给更新链接，本地安装的不给', () => {
    const text = renderPluginList([
      bundle({ name: 'dsh-reg', version: '2.0.0' }),
      bundle({ name: 'dsh-local', version: '1.0.0', update: undefined, enabled: false }),
      bundle({ name: 'dsh-git', version: '3.0.0', update: 'git' }),
    ], 1, { 'dsh-reg': '2.1.0', 'dsh-local': '2.0.0', 'dsh-git': '3.1.0' });

    expect(text).toContain(
      '**dsh-reg** · `2.0.0` → `2.1.0` · <qqbot-cmd-input text="/plugins update dsh-reg" show="更新"/>',
    );
    expect(text).not.toContain('已停用');
    expect(text).toContain('<qqbot-cmd-input text="/plugins disable dsh-reg" show="停用"/>');
    expect(text).toContain('<qqbot-cmd-input text="/plugins enable dsh-local" show="启用"/>');
    expect(text).not.toContain('/plugins update dsh-local');
    expect(text).not.toContain('/plugins update dsh-git');
  });

  it('没有查到新版本时不给更新链接', () => {
    const text = renderPluginList([bundle({ name: 'dsh-reg', version: '2.0.0' })], 1);
    expect(text).toContain('**dsh-reg** · `2.0.0`');
    expect(text).not.toContain('/plugins update dsh-reg');
  });

  it('每行恰好一个切换按钮，方向由当前启用状态决定', () => {
    const text = renderPluginList([
      bundle({ name: 'dsh-on', version: '1.0.0', enabled: true }),
      bundle({ name: 'dsh-off', version: '1.0.0', enabled: false }),
    ], 1);

    expect(text).toContain('<qqbot-cmd-input text="/plugins disable dsh-on" show="停用"/>');
    expect(text).toContain('<qqbot-cmd-input text="/plugins enable dsh-off" show="启用"/>');
    expect(text).not.toContain('/plugins enable dsh-on');
    expect(text).not.toContain('/plugins disable dsh-off');
  });

  it('没有插件时给出安装入口', () => {
    const text = renderPluginList([], 1);
    expect(text).toContain('（0 个）');
    expect(text).toContain('/plugins install');
  });

  it('后台检查到新版本时标出箭头，与已装版本相同时不标', () => {
    const text = renderPluginList(
      [bundle({ name: 'dsh-a', version: '1.0.0' }), bundle({ name: 'dsh-b', version: '2.0.0' })],
      1,
      { 'dsh-a': '1.2.0', 'dsh-b': '2.0.0' },
    );
    expect(text).toContain('**dsh-a** · `1.0.0` → `1.2.0`');
    expect(text).toContain('**dsh-b** · `2.0.0`');
    expect(text).not.toContain('→ `2.0.0`');
  });

  it('页脚统一给安装 / 更新 / 检查 / 热重载四个链接', () => {
    const text = renderPluginList([bundle({ name: 'dsh-a' })], 1);
    expect(text).toContain('text="/plugins install" show="安装插件"');
    expect(text).toContain('text="/plugins update" show="更新插件"');
    expect(text).toContain('text="/plugins check" show="检查更新"');
    expect(text).toContain('text="/plugins reload" show="热重载"');
  });

  it('按 10 条一页切分，多页保留分页与命令链接', () => {
    const bundles = Array.from({ length: 12 }, (_, i) => bundle({ name: `dsh-${String(i).padStart(2, '0')}` }));
    const page2 = renderPluginList(bundles, 2);

    expect(page2).toContain('第 2/2 页');
    expect(page2).toContain('dsh-10');
    expect(page2).not.toContain('dsh-00');
    expect(page2).toContain('/plugins update');
  });

  it('页码越界时夹到有效范围', () => {
    const bundles = [bundle({ name: 'dsh-a' })];
    expect(renderPluginList(bundles, 9)).toContain('dsh-a');
  });
});

describe('renderPluginCheck', () => {
  it('没有可自动更新的插件时说明原因', () => {
    expect(renderPluginCheck({ checked: 0, versions: {}, failed: [] })).toBe('✅ 没有可自动更新的插件');
  });

  it('均已是最新时直说，不给多余入口', () => {
    expect(renderPluginCheck({ checked: 2, versions: {}, failed: [] })).toBe('✅ 已检查 2 个插件，均已是最新版本');
  });

  it('有更新时给数量与列表入口', () => {
    expect(renderPluginCheck({ checked: 3, versions: { 'dsh-a': '1.1.0', 'dsh-b': '2.0.0' }, failed: [] })).toBe(
      '✅ 已检查 3 个插件，2 个可更新\n<qqbot-cmd-input text="/plugins" show="查看列表"/>',
    );
  });

  it('部分查询失败时降级为警告，并列出口数量与重试入口', () => {
    expect(renderPluginCheck({ checked: 2, versions: { 'dsh-a': '1.1.0' }, failed: ['dsh-b'] })).toBe(
      '⚠️ 已检查 2 个插件，1 个可更新，1 个查询失败\n'
        + '<qqbot-cmd-input text="/plugins" show="查看列表"/> · <qqbot-cmd-input text="/plugins check" show="重试"/>',
    );
  });

  it('全部查询失败时不冒充最新', () => {
    expect(renderPluginCheck({ checked: 2, versions: {}, failed: ['dsh-a', 'dsh-b'] })).toBe(
      '⚠️ 已检查 2 个插件，2 个查询失败\n<qqbot-cmd-input text="/plugins check" show="重试"/>',
    );
  });
});

describe('renderPluginResult', () => {
  const base = { startedAt: 1, action: 'install' as const, target: 'dsh-x' };

  it('还在跑时不产出文案', () => {
    expect(renderPluginResult(base)).toBeUndefined();
  });

  it('安装成功带上版本', () => {
    expect(renderPluginResult({ ...base, phase: 'done', name: 'dsh-x', version: '1.2.0' }))
      .toBe('✅ 已安装 dsh-x@1.2.0');
  });

  it('需要重启时补一行警告', () => {
    expect(renderPluginResult({ ...base, phase: 'done', version: '1.2.0', application: 'restart-required' }))
      .toBe('✅ 已安装 dsh-x@1.2.0\n⚠️ 重启 dsh 后生效');
  });

  it('失败按原因码翻译，不裸露 code', () => {
    expect(renderPluginResult({ ...base, phase: 'failed', code: 'already-installed' }))
      .toBe('❌ 安装失败: 已经安装，更新用 /plugins update');
  });

  it('构建脚本被拦下时给出批准后重试的按钮', () => {
    const text = renderPluginResult({ ...base, phase: 'failed', code: 'pending-builds', pendingBuilds: ['esbuild'] });
    expect(text).toContain('⚠️ 安装被构建脚本拦下: esbuild');
    expect(text).toContain('--allow-builds=esbuild');
  });

  it('更新成功显示版本变化', () => {
    expect(renderPluginResult({
      startedAt: 1,
      action: 'update',
      target: 'dsh-x',
      phase: 'done',
      from: '1.0.0',
      to: '1.1.0',
    })).toBe('✅ 已更新 dsh-x: 1.0.0 → 1.1.0');
  });

  it('没有更新时说明已是最新', () => {
    expect(renderPluginResult({
      startedAt: 1,
      action: 'update',
      target: 'dsh-x',
      phase: 'done',
      upToDate: true,
      version: '1.0.0',
    })).toBe('✅ 已是最新版本: dsh-x@1.0.0');
  });

  it('启用 / 停用成功回执只带名字与方向', () => {
    const enable = {
      startedAt: 1, action: 'enable' as const, target: 'dsh-x', phase: 'done' as const,
    };
    expect(renderPluginResult(enable)).toBe('✅ 已启用 dsh-x');
    expect(renderPluginResult({ ...enable, action: 'disable' as const })).toBe('✅ 已停用 dsh-x');
  });

  it('启停需要重启时补警告行，被 profile 覆盖时说明覆盖', () => {
    const base = { startedAt: 1, action: 'enable' as const, target: 'dsh-x', phase: 'done' as const };
    expect(renderPluginResult({ ...base, application: 'restart-required' as const }))
      .toBe('✅ 已启用 dsh-x\n⚠️ 重启 dsh 后生效');
    expect(renderPluginResult({ ...base, application: 'overridden' as const }))
      .toBe('⚠️ 已启用 dsh-x，profile 里的配置会覆盖它');
  });

  it('启停失败按方向翻译，不裸露 code', () => {
    expect(renderPluginResult({
      startedAt: 1, action: 'disable' as const, target: 'dsh-x', phase: 'failed' as const, code: 'not-bundle',
    })).toBe('❌ 停用失败: 这个包不是 dsh 插件');
  });

  it('更新失败且已回滚时说明回到了哪个版本', () => {
    expect(renderPluginResult({
      startedAt: 1,
      action: 'update',
      target: 'dsh-x',
      phase: 'failed',
      code: 'operation-error',
      error: 'pnpm failed',
      from: '1.0.0',
      to: '1.1.0',
      rolledBack: true,
    })).toBe('❌ 更新失败: pnpm failed\n已回到 1.0.0');
  });
});

describe('renderPluginOpStatus', () => {
  const startedAt = Date.now() - 60_000;

  it('无记录返回 undefined', () => {
    expect(renderPluginOpStatus(undefined)).toBeUndefined();
  });

  it('进行中', () => {
    expect(renderPluginOpStatus({ startedAt, action: 'install', target: 'x' })).toContain('🔄');
  });

  it('安装成功', () => {
    const text = renderPluginOpStatus({ startedAt, phase: 'done', action: 'install', target: 'x' });
    expect(text).toContain('✅');
    expect(text).toContain('已安装');
  });

  it('启用 / 停用的状态描述带方向', () => {
    expect(renderPluginOpStatus({ startedAt, action: 'enable', target: 'x' })).toContain('启用中');
    expect(renderPluginOpStatus({ startedAt, action: 'disable', target: 'x' })).toContain('停用中');
    expect(renderPluginOpStatus({ startedAt, phase: 'done', action: 'enable', target: 'x' })).toContain('已启用');
    expect(renderPluginOpStatus({ startedAt, phase: 'done', action: 'disable', target: 'x' })).toContain('已停用');
  });

  it('更新失败', () => {
    const text = renderPluginOpStatus({ startedAt, phase: 'failed', action: 'update', target: 'x' });
    expect(text).toContain('❌');
    expect(text).toContain('更新失败');
  });
});

describe('renderReloadResult', () => {
  it('还在跑时不产出文案', () => {
    expect(renderReloadResult({ startedAt: 1 })).toBeUndefined();
  });

  it('成功区分「换掉了谁」与「没有变化」', () => {
    expect(renderReloadResult({ phase: 'done', startedAt: 1 })).toBe('✅ 已应用变更');
    expect(renderReloadResult({ phase: 'done', startedAt: 1, replaced: [] })).toBe('✅ 没有需要应用的变更');
    expect(renderReloadResult({ phase: 'done', startedAt: 1, replaced: ['a', 'b'] }))
      .toBe('✅ 已应用变更: a · b');
    expect(renderReloadResult({ phase: 'done', startedAt: 1, replaced: ['a', 'b', 'c', 'd'] }))
      .toBe('✅ 已应用变更: a · b · c 等 4 个');
  });

  it('部分改动需重启时补警告，不丢失已应用说明', () => {
    expect(renderReloadResult({ phase: 'done', startedAt: 1, replaced: ['a'], restartReason: 'pkg' }))
      .toBe('✅ 已应用变更: a\n⚠️ 部分改动需重启 dsh 才生效');
    expect(renderReloadResult({ phase: 'done', startedAt: 1, replaced: [], restartReason: 'pkg' }))
      .toBe('✅ 没有需要应用的变更\n⚠️ 部分改动需重启 dsh 才生效');
  });

  it('失败带上原因，没有原因时只报失败', () => {
    expect(renderReloadResult({ phase: 'failed', startedAt: 1, error: 'boom' })).toBe('❌ 重载失败: boom');
    expect(renderReloadResult({ phase: 'failed', startedAt: 1 })).toBe('❌ 重载失败');
  });
});

describe('renderReloadStatus', () => {
  const startedAt = Date.now() - 60_000;

  it('无记录返回 undefined', () => {
    expect(renderReloadStatus(undefined)).toBeUndefined();
  });

  it('成功且无需重启', () => {
    expect(renderReloadStatus({ phase: 'done', startedAt })).toContain('✅');
  });

  it('成功但需要重启', () => {
    expect(renderReloadStatus({ phase: 'done', startedAt, restartReason: 'package-moved' })).toContain('⚠️');
  });

  it('失败', () => {
    expect(renderReloadStatus({ phase: 'failed', startedAt, error: 'boom' })).toContain('❌');
  });

  it('进行中（还没有结论）', () => {
    expect(renderReloadStatus({ startedAt })).toContain('🔄');
  });
});
