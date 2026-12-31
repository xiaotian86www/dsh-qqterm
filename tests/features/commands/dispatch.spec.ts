import { describe, expect, it, vi } from 'vitest';
import { createCommandRouter, findCommandInvocation } from '../../../src/features/commands/dispatch.ts';
import { createCommandRegistry } from '../../../src/features/commands/availability.ts';
import type { CommandContext, SlashCommand } from '../../../src/features/commands/types.ts';
import type { InboundMessage } from '../../../src/features/ports.ts';
import type { SessionManager } from '../../../src/features/session/index.ts';

function command(name: string | string[], handler: (ctx: CommandContext) => void | Promise<void> = () => {}): SlashCommand {
  return { name, group: '测试', handler };
}

function message(text: string, extra: Partial<InboundMessage> = {}): InboundMessage {
  return { text, attachments: [], ...extra };
}

function managerOf(tryAnswer?: (text: string) => boolean): SessionManager {
  return { tryAnswer: tryAnswer ?? vi.fn(() => false) } as unknown as SessionManager;
}

describe('findCommandInvocation', () => {
  it('识别前缀、别名、大小写与全角斜杠', () => {
    const commands = [command(['reasoning', 'think']), command('help')];
    expect(findCommandInvocation('/think high', commands)).toMatchObject({ name: 'think', raw: 'high' });
    expect(findCommandInvocation('／HELP', commands)).toMatchObject({ name: 'help', raw: '' });
  });

  it('多行参数原样保留', () => {
    expect(findCommandInvocation('/to s:abc -- 第一行\n第二行', [command('to')])).toMatchObject({
      name: 'to',
      raw: 's:abc -- 第一行\n第二行',
    });
  });

  it('忽略 @ 标记，普通文本和未注册命令不命中', () => {
    const commands = [command('model')];
    expect(findCommandInvocation('<@!123456> /model', commands)?.name).toBe('model');
    for (const text of ['/usr/local/bin', '/ model', 'hello /model', '/Model?', '/modle']) {
      expect(findCommandInvocation(text, commands), text).toBeUndefined();
    }
  });
});

describe('createCommandRouter', () => {
  it('命中命令时构造上下文并调用 handler，不查待答回答', async () => {
    const contexts: CommandContext[] = [];
    const tryAnswer = vi.fn(() => true);
    const quote = { text: '被引用', truncated: false, attachments: [] };
    const router = createCommandRouter(createCommandRegistry([command(['reasoning', 'think'], (ctx) => { contexts.push(ctx); })]), {
      manager: managerOf(tryAnswer),
      sendText: () => {},
    });

    expect(await router.handle(message('/think high\nmore', { quote }))).toBe(true);
    expect(contexts[0]).toMatchObject({ name: 'think', raw: 'high\nmore', text: '/think high\nmore', quote });
    expect(tryAnswer).not.toHaveBeenCalled();
  });

  it('没有命中命令时，待答回答优先于未知指令', async () => {
    const tryAnswer = vi.fn(() => true);
    const router = createCommandRouter(createCommandRegistry([]), { manager: managerOf(tryAnswer), sendText: () => {} });

    expect(await router.handle(message(' 1 '))).toBe(true);
    expect(tryAnswer).toHaveBeenCalledWith('1');
  });

  it('未知指令回复建议并消费消息', async () => {
    const sent: string[] = [];
    const router = createCommandRouter(createCommandRegistry([command('model')]), {
      manager: managerOf(),
      sendText: (body) => { sent.push(body); },
    });

    expect(await router.handle(message('/modle'))).toBe(true);
    expect(sent[0]).toContain('没有 `/modle` 这个指令');
    expect(sent[0]).toContain('/model');
  });

  it('普通文本交给提示词路径', async () => {
    const router = createCommandRouter(createCommandRegistry([command('model')]), { manager: managerOf(), sendText: () => {} });
    for (const text of ['hello', '帮我看看 /etc/hosts', 'hello /model']) {
      expect(await router.handle(message(text)), text).toBe(false);
    }
  });

  it('斜杠开头但未匹配命令的任何文本都按未知指令处理', async () => {
    const sent: string[] = [];
    const router = createCommandRouter(createCommandRegistry([command('model')]), {
      manager: managerOf(),
      sendText: (body) => { sent.push(body); },
    });
    for (const text of ['/usr/local/bin', '/今天天气怎么样', '/', '/模型', '/ model']) {
      sent.length = 0;
      expect(await router.handle(message(text)), text).toBe(true);
      expect(sent[0], text).toContain('没有');
    }
  });

  it('handler 抛错时记日志并给出失败提示', async () => {
    const sent: string[] = [];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const router = createCommandRouter(createCommandRegistry([command('boom', () => { throw new Error('bad'); })]), {
      manager: managerOf(),
      sendText: (body) => { sent.push(body); },
      logger,
    });

    expect(await router.handle(message('/boom'))).toBe(true);
    expect(sent[0]).toContain('处理指令时出现异常');
    expect(logger.error).toHaveBeenCalled();
  });
});
