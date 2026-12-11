/**
 * 平台层接口：两个动作、不做任何加工、错误原样抛出。
 *
 * 切分、规整、重试、入队都在上层的发送层（delivery.ts），这里只钉住边界。
 */
import { describe, expect, it, vi } from 'vitest';
import { createPlatform, type QQBotSender } from '../../src/transport/platform.ts';
import type { ReplyTarget } from '../../src/types.ts';

const TARGET: ReplyTarget = { scope: 'c2c', targetId: 'u1' };

function fakeBot(sendMarkdown: (target: ReplyTarget, body: string, opts?: unknown) => Promise<unknown>): QQBotSender {
  return { sendMarkdown } as unknown as QQBotSender;
}

describe('平台层接口', () => {
  it('sendMarkdown 只转发，不改写内容', async () => {
    const sendMarkdown = vi.fn(async () => ({}));
    const platform = createPlatform(fakeBot(sendMarkdown));
    const tag = '<qqbot-cmd-input text="/stop" show="停止"/>';

    await platform.sendMarkdown(TARGET, tag);

    expect(sendMarkdown).toHaveBeenCalledTimes(1);
    expect(sendMarkdown).toHaveBeenCalledWith(TARGET, tag);
  });

  it('sendKeyboard 把键盘原样交给 bot', async () => {
    const sendMarkdown = vi.fn(async () => ({}));
    const platform = createPlatform(fakeBot(sendMarkdown));
    const keyboard = { content: { rows: [] } } as never;

    await platform.sendKeyboard(TARGET, '卡片', keyboard);

    expect(sendMarkdown).toHaveBeenCalledWith(TARGET, '卡片', { keyboard });
  });

  it('平台错误原样抛出：不吞、不重试', async () => {
    const platform = createPlatform(fakeBot(async () => { throw new Error('boom'); }));

    await expect(platform.sendMarkdown(TARGET, 'x')).rejects.toThrow('boom');
    await expect(platform.sendKeyboard(TARGET, 'x', {} as never)).rejects.toThrow('boom');
  });
});
