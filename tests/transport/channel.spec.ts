/**
 * 通道层：只转发、只分类、只提供措辞，不切分、不改写、不重试。
 *
 * 容量、异常翻译、内容类失败的文案都是通道事实，上层不该各写一遍；分类与措辞是
 * 纯函数，不挂在连接对象上。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ChannelError,
  classifyDeliveryError,
  createChannel,
  noticeFor,
  TEXT_CHUNK_LIMIT,
  type QQBotSender,
} from '../../src/transport/channel.ts';
import type { ReplyTarget } from '../../src/types.ts';

const TARGET: ReplyTarget = { scope: 'c2c', targetId: 'u1' };

function fakeBot(sendMarkdown: (target: ReplyTarget, body: string, opts?: unknown) => Promise<unknown>): QQBotSender {
  return { sendMarkdown } as unknown as QQBotSender;
}

function apiError(bizCode: number): Error {
  return Object.assign(new Error('biz ' + bizCode), { bizCode });
}

describe('通道接口', () => {
  it('不带键盘：只转发，不改写内容', async () => {
    const sendMarkdown = vi.fn(async () => ({}));
    const channel = createChannel(fakeBot(sendMarkdown));
    const tag = '<qqbot-cmd-input text="/stop" show="停止"/>';

    await channel.send(TARGET, { markdown: tag });

    expect(sendMarkdown).toHaveBeenCalledTimes(1);
    expect(sendMarkdown).toHaveBeenCalledWith(TARGET, tag);
  });

  it('带键盘：键盘原样交给 bot', async () => {
    const sendMarkdown = vi.fn(async () => ({}));
    const channel = createChannel(fakeBot(sendMarkdown));
    const keyboard = { content: { rows: [] } } as never;

    await channel.send(TARGET, { markdown: '卡片', keyboard });

    expect(sendMarkdown).toHaveBeenCalledWith(TARGET, '卡片', { keyboard });
  });

  it('容量默认是通道上限，可注入更小的值', () => {
    expect(createChannel(fakeBot(async () => ({}))).capacity).toBe(TEXT_CHUNK_LIMIT);
    expect(createChannel(fakeBot(async () => ({})), { limit: 20 }).capacity).toBe(20);
  });

  it('失败原样抛出：不吞、不重试', async () => {
    let calls = 0;
    const channel = createChannel(fakeBot(async () => {
      calls += 1;
      throw new Error('boom');
    }));

    await expect(channel.send(TARGET, { markdown: 'x' })).rejects.toThrow('boom');
    expect(calls).toBe(1);
  });
});

describe('通道语言', () => {
  it('把平台异常翻译成通道结局', () => {
    expect(classifyDeliveryError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))).toBe('transient');
    expect(classifyDeliveryError(apiError(40054007))).toBe('oversize');
    expect(classifyDeliveryError(apiError(40034006))).toBe('blocked');
    expect(classifyDeliveryError(apiError(40054016))).toBe('unavailable');
  });

  it('媒体失败按体积与格式归到已有的内容类结局', () => {
    expect(classifyDeliveryError(new Error('file size exceeds limit'))).toBe('oversize');
    expect(classifyDeliveryError(new Error('图片过大'))).toBe('oversize');
    expect(classifyDeliveryError(new Error('unsupported file format'))).toBe('blocked');
    expect(classifyDeliveryError(new Error('文件格式不支持'))).toBe('blocked');
  });

  it('发送方带上的通道语言优先于码表', () => {
    expect(classifyDeliveryError(new ChannelError('missing', 'blocked'))).toBe('blocked');
    expect(classifyDeliveryError(
      Object.assign(new ChannelError('blocked by policy', 'blocked'), { bizCode: 40054007 }),
    )).toBe('blocked');
  });

  it('只有内容类失败有面向用户的措辞', () => {
    expect(noticeFor('blocked')).toContain('被 QQ 拦截');
    expect(noticeFor('oversize')).toContain('超过长度上限');
    expect(noticeFor('transient')).toBeUndefined();
    expect(noticeFor('unavailable')).toBeUndefined();
  });
});
