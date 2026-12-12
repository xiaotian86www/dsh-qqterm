/**
 * 「重置会话」的二次确认卡片。
 *
 * 命令层把动作包成闭包交给这里，只有点了「确认」才执行；旧卡片、
 * 会话在点击前被换掉，都不能把动作跑掉。
 */
import { describe, it, expect, vi } from 'vitest';
import {
  SessionConfirmChannel,
  buildConfirmKeyboard,
  type SessionConfirmRequest,
} from '../../src/features/session-confirm.ts';
import { decodeButtonData } from '../../src/features/button-utils.ts';
import type { Logger } from '../../src/types.ts';
import type { ChannelSender, Content, Origin } from '../../src/transport/send.ts';
import type { Ask } from '../../src/transport/ask.ts';
import { createTestAsk } from './test-ask.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface SentMessage {
  text: string;
  opts?: { keyboard?: unknown };
}

function createSender(sent: SentMessage[], opts?: { fail?: boolean }): ChannelSender {
  return {
    send: vi.fn(async (_origin: Origin | undefined, content: Content) => {
      if (opts?.fail) return { accepted: false as const, reason: 'transient' as const };
      if (content.kind === 'card') {
        sent.push({ text: content.markdown, opts: { keyboard: content.keyboard } });
        return { accepted: true as const, sent: true as const };
      }
      sent.push({ text: content.kind === 'media' ? content.name : content.markdown });
      return { accepted: true as const, sent: true as const };
    }),
  };
}

function createChannel(
  sent: SentMessage[],
  opts?: { fail?: boolean; currentId?: string | undefined; logger?: Logger },
): { channel: SessionConfirmChannel; ask: Ask; sender: ChannelSender; logger: Logger } {
  const sender = createSender(sent, { fail: opts?.fail });
  const manager = { currentSessionId: () => opts?.currentId };
  const logger = opts?.logger ?? createLogger();
  const ask = createTestAsk(sender, { owner: 'U1', logger });
  const channel = new SessionConfirmChannel(manager, ask, sender, logger);
  return { channel, ask, sender, logger };
}

function request(action: SessionConfirmRequest['action'] = 'reset', currentId?: string): SessionConfirmRequest {
  return {
    action,
    ...(currentId === undefined ? {} : { currentId }),
    run: vi.fn(async () => '✅ 已执行'),
  };
}

/** 从卡片上取某个按钮的 button_data */
function buttonDataOf(keyboard: unknown, decision: 'yes' | 'no'): string {
  const rows = (keyboard as { content: { rows: { buttons: { action: { data: string } }[] }[] } }).content.rows;
  const buttons = rows[0]!.buttons;
  return decision === 'yes' ? buttons[0]!.action.data : buttons[1]!.action.data;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('buildConfirmKeyboard', () => {
  it('两个按钮都带 confirm 判别字段，确认是 primary、取消是 default', () => {
    const keyboard = buildConfirmKeyboard();
    const yes = decodeButtonData(buttonDataOf(keyboard, 'yes'));
    const no = decodeButtonData(buttonDataOf(keyboard, 'no'));

    expect(yes).toEqual({ t: 'confirm', d: 'yes' });
    expect(no).toEqual({ t: 'confirm', d: 'no' });

    const buttons = keyboard.content.rows[0]!.buttons;
    expect(buttons[0]!.render_data.label).toBe('✅ 确认');
    expect(buttons[0]!.render_data.style).toBe(1);
    expect(buttons[1]!.render_data.label).toBe('❌ 取消');
    expect(buttons[1]!.render_data.style).toBe(0);
  });

  it('按钮只写「确认」，重置范围由正文交代', () => {
    expect(buildConfirmKeyboard().content.rows[0]!.buttons[0]!.render_data.label).toBe('✅ 确认');
  });
});

describe('SessionConfirmChannel.offer', () => {
  it('重置发一张带键盘的卡片，正文点明会停掉当前会话', async () => {
    const sent: SentMessage[] = [];
    const { channel } = createChannel(sent);

    expect(await channel.offer(request('reset'))).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toBe(
      [
        '**⚠️ 确认重置会话**',
        '',
        '当前会话会停止。',
        '',
        '> 👇 点「确认」继续',
      ].join('\n'),
    );
    expect(sent[0]!.opts?.keyboard).toBeDefined();
  });

  it('/clear all 的正文点明全部会话都会停止', async () => {
    const sent: SentMessage[] = [];
    const { channel } = createChannel(sent);

    await channel.offer(request('reset-all'));

    expect(sent[0]!.text).toContain('**⚠️ 确认重置全部会话**');
    expect(sent[0]!.text).toContain('全部会话都会停止。');
    expect(sent[0]!.text).toContain('> 👇 点「确认」继续');
  });

  it('发送失败返回 false，调用方应放弃本次动作', async () => {
    const sent: SentMessage[] = [];
    const logger = createLogger();
    const { channel } = createChannel(sent, { fail: true, logger });

    expect(await channel.offer(request('reset'))).toBe(false);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('新卡片作废旧卡片：旧请求 id 点了没有反应', async () => {
    const sent: SentMessage[] = [];
    const { channel, ask } = createChannel(sent);

    await channel.offer(request('reset'));
    const stale = buttonDataOf(sent[0]!.opts?.keyboard, 'yes');
    await channel.offer(request('reset'));

    expect(ask.handleButton(stale, 'U1')).toBe(false);
    expect(sent).toHaveLength(2);
  });
});

describe('SessionConfirmChannel 按钮（经 Ask）', () => {
  it('非 owner 点击不执行闭包，缺身份同样拒绝', async () => {
    const sent: SentMessage[] = [];
    const { channel, ask } = createChannel(sent);
    const req = request('reset');
    await channel.offer(req);
    const yes = buttonDataOf(sent[0]!.opts?.keyboard, 'yes');

    expect(ask.handleButton(yes, 'U2')).toBe(false);
    expect(ask.handleButton(yes, undefined)).toBe(false);
    expect(req.run).not.toHaveBeenCalled();
  });

  it('点确认：执行闭包并把回执发回聊天', async () => {
    const sent: SentMessage[] = [];
    const { channel, ask } = createChannel(sent);
    const req = request('reset');
    await channel.offer(req);

    expect(ask.handleButton(buttonDataOf(sent[0]!.opts?.keyboard, 'yes'), 'U1')).toBe(true);
    await sleep(10);

    expect(req.run).toHaveBeenCalledTimes(1);
    expect(sent[1]!.text).toBe('✅ 已执行');
  });

  it('点取消：只回「已取消」，不执行', async () => {
    const sent: SentMessage[] = [];
    const { channel, ask } = createChannel(sent);
    const req = request('reset');
    await channel.offer(req);

    expect(ask.handleButton(buttonDataOf(sent[0]!.opts?.keyboard, 'no'), 'U1')).toBe(true);
    await sleep(10);

    expect(req.run).not.toHaveBeenCalled();
    expect(sent[1]!.text).toBe('✅ 已取消');
  });

  it('卡片发出后会话被换掉：拒绝执行，提示重新发命令', async () => {
    const sent: SentMessage[] = [];
    const { channel, ask } = createChannel(sent, { currentId: 'sess-2' });
    const req = request('reset', 'sess-1');
    await channel.offer(req);

    expect(ask.handleButton(buttonDataOf(sent[0]!.opts?.keyboard, 'yes'), 'U1')).toBe(true);
    await sleep(10);

    expect(req.run).not.toHaveBeenCalled();
    expect(sent[1]!.text).toBe('⚠️ 当前会话已变化，重新发一次命令。');
  });

  it('执行抛错时回原因，不让异常冒到网关', async () => {
    const sent: SentMessage[] = [];
    const { channel, ask } = createChannel(sent);
    const req: SessionConfirmRequest = {
      action: 'reset',
      run: vi.fn(async () => {
        throw new Error('db locked');
      }),
    };
    await channel.offer(req);

    expect(ask.handleButton(buttonDataOf(sent[0]!.opts?.keyboard, 'yes'), 'U1')).toBe(true);
    await sleep(10);

    expect(sent[1]!.text).toBe('❌ 操作失败: db locked');
  });

  it('不是 confirm 的按钮 / 缺请求 id 一律忽略', async () => {
    const { ask } = createChannel([]);
    expect(ask.handleButton(JSON.stringify({ t: 'retry', d: 'resend' }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ t: 'confirm', d: 'yes' }), 'U1')).toBe(false);
  });

  it('cancelPending 之后卡片失效', async () => {
    const sent: SentMessage[] = [];
    const { channel, ask } = createChannel(sent);
    const req = request('reset');
    await channel.offer(req);

    channel.cancelPending();
    expect(ask.handleButton(buttonDataOf(sent[0]!.opts?.keyboard, 'yes'), 'U1')).toBe(false);
    expect(req.run).not.toHaveBeenCalled();
  });
});
