/**
 * PlatformPort：唯一直接调用 QQ bot 的地方。
 *
 * 目标在创建时绑定，调用点只交一帧；身份校验也收在这里。分类与措辞是纯函数，
 * 不挂在连接对象上。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ChannelError,
  classifyDeliveryError,
  createPlatformPort,
  noticeFor,
  TEXT_CHUNK_LIMIT,
  type QQBotSender,
} from '../../src/transport/platform-port.ts';
import type { ReplyTarget } from '../../src/types.ts';

const TARGET: ReplyTarget = { scope: 'c2c', targetId: 'u1' };

function fakeBot(sendMarkdown: (target: ReplyTarget, body: string, opts?: unknown) => Promise<unknown>): QQBotSender {
  return { sendMarkdown } as unknown as QQBotSender;
}

function apiError(bizCode: number): Error {
  return Object.assign(new Error('biz ' + bizCode), { bizCode });
}

describe('PlatformPort 接口', () => {
  it('不带键盘：只转发，目标在创建时绑定', async () => {
    const sendMarkdown = vi.fn(async () => ({}));
    const chat = createPlatformPort(fakeBot(sendMarkdown), { owner: 'u1' });
    const tag = '<qqbot-cmd-input text="/stop" show="停止"/>';

    await chat.send({ markdown: tag });

    expect(sendMarkdown).toHaveBeenCalledTimes(1);
    expect(sendMarkdown).toHaveBeenCalledWith(TARGET, tag);
  });

  it('带键盘：键盘原样交给 bot', async () => {
    const sendMarkdown = vi.fn(async () => ({}));
    const chat = createPlatformPort(fakeBot(sendMarkdown), { owner: 'u1' });
    const keyboard = { content: { rows: [] } } as never;

    await chat.send({ markdown: '卡片', keyboard });

    expect(sendMarkdown).toHaveBeenCalledWith(TARGET, '卡片', { keyboard });
  });

  it('容量默认是通道上限，可注入更小的值', () => {
    expect(createPlatformPort(fakeBot(async () => ({})), { owner: 'u1' }).capacity).toBe(TEXT_CHUNK_LIMIT);
    expect(createPlatformPort(fakeBot(async () => ({})), { owner: 'u1', limit: 20 }).capacity).toBe(20);
  });

  it('失败原样抛出：不吞、不重试', async () => {
    let calls = 0;
    const chat = createPlatformPort(fakeBot(async () => {
      calls += 1;
      throw new Error('boom');
    }), { owner: 'u1' });

    await expect(chat.send({ markdown: 'x' })).rejects.toThrow('boom');
    expect(calls).toBe(1);
  });

  it('只认绑定用户：空 owner 谁都不认', () => {
    const chat = createPlatformPort(fakeBot(async () => ({})), { owner: 'u1' });
    expect(chat.isOwner('u1')).toBe(true);
    expect(chat.isOwner('u2')).toBe(false);
    expect(chat.isOwner(undefined)).toBe(false);
    expect(createPlatformPort(fakeBot(async () => ({})), { owner: '' }).isOwner('u1')).toBe(false);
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
