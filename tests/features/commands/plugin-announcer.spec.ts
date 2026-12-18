import { describe, expect, it, vi } from 'vitest';
import { createPluginResultPresenter } from '../../../src/features/commands/plugin-announcer.ts';
import type { OutboundPort } from '../../../src/features/ports.ts';

function setup() {
  const text = vi.fn();
  const presenter = createPluginResultPresenter({ text } as unknown as OutboundPort);
  return { presenter, text };
}

describe('createPluginResultPresenter', () => {
  it('操作结论渲染成交互文案后交给出站门面', () => {
    const { presenter, text } = setup();

    presenter.pluginOp({ phase: 'done', action: 'enable', target: 'dsh-x', startedAt: 1 });
    presenter.pluginOp({ phase: 'failed', action: 'install', target: 'dsh-x', code: 'not-bundle', startedAt: 1 });

    expect(text.mock.calls.map((call) => call[0])).toEqual([
      '✅ 已启用 dsh-x',
      '❌ 安装失败: 这个包不是 dsh 插件',
    ]);
  });

  it('还没结论的操作不发送', () => {
    const { presenter, text } = setup();

    presenter.pluginOp({ action: 'install', target: 'dsh-x', startedAt: 1 });

    expect(text).not.toHaveBeenCalled();
  });

  it('热重载结论渲染后再交给出站门面', () => {
    const { presenter, text } = setup();

    presenter.reload({ phase: 'done', startedAt: 1, replaced: ['a'], restartReason: 'pkg' });

    expect(text).toHaveBeenCalledWith('✅ 已应用变更: a\n⚠️ 部分改动需重启 dsh 才生效');
  });
});
