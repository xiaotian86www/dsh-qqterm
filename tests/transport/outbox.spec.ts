import { describe, it, expect, vi } from 'vitest';
import { Outbox, classifyDeliveryError } from '../../src/transport/outbox.ts';
import type { Logger } from '../../src/types.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function failure(status: number): Error & { status: number } {
  return Object.assign(new Error(`http ${status}`), { status });
}

describe('classifyDeliveryError', () => {
  it('401 / 403 是渠道级失效，不重试', () => {
    expect(classifyDeliveryError(failure(401))).toBe('unavailable');
    expect(classifyDeliveryError(failure(403))).toBe('unavailable');
  });

  it('网络错误与 5xx / 429 是暂不可用', () => {
    expect(classifyDeliveryError(Object.assign(new Error('boom'), { code: 'ECONNRESET' }))).toBe('transient');
    expect(classifyDeliveryError(failure(503))).toBe('transient');
    expect(classifyDeliveryError(failure(429))).toBe('transient');
  });

  it('超长与内容违规是内容类失败', () => {
    // 真实失败长这样：HTTP 400 + err_code，SDK 包成 ApiError(httpStatus, bizCode)
    expect(classifyDeliveryError(Object.assign(new Error('invalid request'), { httpStatus: 400, bizCode: 40054007 }))).toBe('oversize');
    expect(classifyDeliveryError(Object.assign(new Error('invalid request'), { httpStatus: 400, bizCode: 40034006 }))).toBe('blocked');
    expect(classifyDeliveryError(new Error('message too long'))).toBe('oversize');
    expect(classifyDeliveryError(new Error('sensitive content detected'))).toBe('blocked');
  });

  it('机器人已下线是渠道级失效', () => {
    expect(classifyDeliveryError(Object.assign(new Error('robot offline'), { httpStatus: 400, bizCode: 40054016 }))).toBe('unavailable');
  });

  it('认不出的错误按暂不可用处理（宁可多试一次）', () => {
    expect(classifyDeliveryError(new Error('unknown'))).toBe('transient');
  });
});

describe('Outbox', () => {
  it('暂不可用时不在队列里重试，直接入队等信号', async () => {
    const logger = createLogger();
    const outbox = new Outbox({ logger });
    const run = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(undefined);

    await expect(outbox.deliver('s1', 'sendMarkdown', run)).resolves.toBe('queued');
    expect(run).toHaveBeenCalledTimes(1);
    expect(outbox.pendingCount('s1')).toBe(1);

    await outbox.flush();
    expect(outbox.pendingCount()).toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('恢复后仍暂不可用就留在队首，不丢消息', async () => {
    const logger = createLogger();
    const outbox = new Outbox({ logger });
    const run = vi.fn().mockRejectedValue(new Error('timeout'));

    await expect(outbox.deliver('s1', 'sendMarkdown', run)).resolves.toBe('queued');
    await outbox.flush();
    expect(run).toHaveBeenCalledTimes(2);
    expect(outbox.pendingCount()).toBe(1);
  });

  it('补发时才被判死的消息交给 onDrop 告知用户', async () => {
    const logger = createLogger();
    const outbox = new Outbox({ logger });
    const onDrop = vi.fn();
    const run = vi.fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('message too long'));

    await expect(outbox.deliver('s1', 'sendMarkdown', run, onDrop)).resolves.toBe('queued');
    expect(onDrop).not.toHaveBeenCalled();

    await outbox.flush();
    expect(onDrop).toHaveBeenCalledWith('oversize');
    expect(outbox.pendingCount()).toBe(0);
  });

  it('队伍非空时后续消息直接排队，恢复后按原顺序补发', async () => {
    const logger = createLogger();
    const order: string[] = [];
    let down = true;
    const outbox = new Outbox({ logger });
    const send = (label: string) => async (): Promise<void> => {
      if (down) throw new Error('timeout');
      order.push(label);
    };

    await outbox.deliver('s1', 'a', send('a'));
    await outbox.deliver('s1', 'b', send('b'));
    await outbox.deliver('s1', 'c', send('c'));
    expect(order).toEqual([]);
    expect(outbox.pendingCount()).toBe(3);

    down = false;
    await outbox.flush();
    expect(order).toEqual(['a', 'b', 'c']);
    expect(outbox.pendingCount()).toBe(0);
  });

  it('flush 遇到仍不可用就停在队首，不丢消息', async () => {
    const logger = createLogger();
    const outbox = new Outbox({ logger });
    await outbox.deliver('s1', 'sendMarkdown', async () => { throw new Error('timeout'); });
    await outbox.deliver('s1', 'sendMarkdown', async () => { throw new Error('timeout'); });

    await outbox.flush();
    expect(outbox.pendingCount()).toBe(2);
  });

  it('鉴权失败清空队列并通知渠道失效', async () => {
    const logger = createLogger();
    const broken = vi.fn();
    const outbox = new Outbox({ logger, onChannelBroken: broken });
    const authError = Object.assign(new Error('unauthorized'), { status: 401 });
    const flip = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValue(authError);
    await outbox.deliver('s1', 'sendMarkdown', flip);
    expect(outbox.pendingCount()).toBeGreaterThan(0);

    // flush 时队首撞上 401：整条渠道失效，队列清空并通知
    await outbox.flush();
    expect(broken).toHaveBeenCalledTimes(1);
    expect(outbox.pendingCount()).toBe(0);
  });

  it('内容类失败不入队，原样交给调用方降级', async () => {
    const logger = createLogger();
    const outbox = new Outbox({ logger });
    const run = vi.fn(async () => { throw new Error('message too long'); });

    await expect(outbox.deliver('s1', 'sendMarkdown', run)).resolves.toBe('oversize');
    expect(run).toHaveBeenCalledTimes(1);
    expect(outbox.pendingCount()).toBe(0);
  });

  it('同一会话的发送串行：前一条没结束，后一条不发', async () => {
    const outbox = new Outbox({ logger: createLogger() });
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const first = outbox.deliver('s1', 'a', async () => {
      order.push('a:start');
      await gate;
      order.push('a:end');
    });
    const second = outbox.deliver('s1', 'b', async () => { order.push('b'); });
    await Promise.resolve();
    expect(order).toEqual(['a:start']);

    release();
    await expect(first).resolves.toBe('sent');
    await expect(second).resolves.toBe('sent');
    expect(order).toEqual(['a:start', 'a:end', 'b']);
  });

  it('order 排在同一条会话时间线上：队里有积压就排到队尾', async () => {
    const outbox = new Outbox({ logger: createLogger() });
    let down = true;
    await outbox.deliver('s1', 'text', async () => { if (down) throw new Error('timeout'); });

    const file = vi.fn(async () => {});
    await expect(outbox.order('s1', 'files', file)).resolves.toBe('queued');
    expect(file).not.toHaveBeenCalled();

    down = false;
    await outbox.flush();
    expect(file).toHaveBeenCalledTimes(1);
  });

  it('order 无积压时直接执行并返回 sent', async () => {
    const outbox = new Outbox({ logger: createLogger() });
    const file = vi.fn(async () => {});
    await expect(outbox.order('s1', 'files', file)).resolves.toBe('sent');
    expect(file).toHaveBeenCalledTimes(1);
  });
});
