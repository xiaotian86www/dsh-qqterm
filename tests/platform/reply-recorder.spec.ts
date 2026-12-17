import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { describe, expect, it } from 'vitest';
import { replyRecorder } from '../../src/platform/reply-recorder.ts';
import type { ReplyStore } from '../../src/platform/reply-store.ts';
import { makeReplyStore } from '../fixtures/reply.ts';
import type { Logger } from '../../src/types.ts';

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function makeStore(): ReplyStore {
  return makeReplyStore(logger).store;
}

function context(msgId: string | undefined, timestamp?: string): MiddlewareContext {
  return {
    message: { timestamp: timestamp ?? new Date().toISOString() },
    replyTarget: { scope: 'c2c', targetId: 'u1', msgId },
  } as unknown as MiddlewareContext;
}

describe('replyRecorder', () => {
  it('登记 msgId 后继续调用下一个中间件', async () => {
    const store = makeStore();
    let called = false;
    await replyRecorder(store)(context('m1'), async () => {
      called = true;
    });

    expect(called).toBe(true);
    expect(store.resolve({ scope: 'c2c', targetId: 'u1' }, true).msgId).toBe('m1');
  });

  it('用消息自带的时间登记（过期补发的消息不会续命）', async () => {
    const store = makeReplyStore(logger).store;
    const stale = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    await replyRecorder(store)(context('m1', stale), async () => {});

    expect(store.resolve({ scope: 'c2c', targetId: 'u1' }, true).msgId).toBeUndefined();
  });

  it('没有 msgId 的消息不记坏条目', async () => {
    const store = makeStore();
    await replyRecorder(store)(context(undefined), async () => {});

    expect(store.resolve({ scope: 'c2c', targetId: 'u1' }, true).msgId).toBeUndefined();
  });
});
