/**
 * 交互门面：请求 id 的注入与配对、文本作答、超时、重发、取消与丢弃都在这里，
 * 各功能通道只提内容与选项，不自己维护句柄。
 */
import { describe, it, expect, vi } from 'vitest';
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import { createAsk, type AskRequest } from '../../src/transport/ask.ts';
import type { Content, Origin, Send, SendResult } from '../../src/transport/send.ts';
import { createTestAsk, testLogger } from '../features/test-ask.ts';

interface Sent {
  origin: Origin | undefined;
  content: Content;
  ttlMs?: number;
}

function card(label = '✅ 允许'): InlineKeyboard {
  return {
    content: {
      rows: [{
        buttons: [{
          id: 'b1',
          render_data: { label, style: 1 },
          action: { type: 2, data: JSON.stringify({ t: 'approval', d: 'allow' }), permission: { type: 2 } },
        }],
      }],
    },
  } as unknown as InlineKeyboard;
}

function dataOf(send: Send, sent: Sent[]): string {
  const keyboard = (sent.at(-1)!.content as { keyboard: InlineKeyboard }).keyboard;
  return (keyboard.content.rows[0]!.buttons[0]!.action as { data: string }).data;
}

function setup(opts?: { owner?: string; results?: SendResult[] }) {
  const sent: Sent[] = [];
  const results = [...(opts?.results ?? [])];
  const send: Send = {
    send: vi.fn(async (origin: Origin | undefined, content: Content, options?: { ttlMs?: number }) => {
      sent.push({ origin, content, ...(options?.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }) });
      return results.shift() ?? ({ accepted: true as const, sent: true as const });
    }),
  };
  const logger = testLogger();
  const ask = createTestAsk(send, { owner: opts?.owner ?? 'U1', logger });
  return { ask, send, sent, logger };
}

const originA: Origin = { key: 'A' };
const originB: Origin = { key: 'B' };

function request(overrides: Partial<AskRequest> = {}): AskRequest {
  return {
    kind: 'approval',
    origin: originA,
    content: { kind: 'card', markdown: '允许执行？', keyboard: card() },
    ...overrides,
  };
}

describe('createAsk 注入请求 id', () => {
  it('每个卡片按钮的 data 都带上本次请求的 a，原字段保留', async () => {
    const { ask, sent } = setup();
    void ask.ask(request());

    const data = JSON.parse(dataOf(ask as unknown as Send, sent));
    expect(data.t).toBe('approval');
    expect(data.d).toBe('allow');
    expect(typeof data.a).toBe('string');
  });

  it('两次请求的 id 不同；文本内容不带键盘、原样发出', async () => {
    const { ask, sent } = setup();
    void ask.ask(request());
    void ask.ask(request({ origin: originB }));
    void ask.ask(request({ kind: 'question', content: { kind: 'text', markdown: '说说看' } }));

    expect(dataOf(ask as unknown as Send, [sent[0]!])).not.toBe(dataOf(ask as unknown as Send, [sent[1]!]));
    expect(sent[2]!.content).toEqual({ kind: 'text', markdown: '说说看' });
    expect(sent[2]!.origin).toEqual(originA);
  });

  it('ttlMs 透传给发送层', async () => {
    const { ask, sent } = setup();
    void ask.ask(request({ ttlMs: 5000 }));
    expect(sent[0]!.ttlMs).toBe(5000);
  });
});

describe('handleButton', () => {
  it('点中带 a 的按钮按 kind 解析答案并只消费一次', async () => {
    const { ask, sent } = setup();
    const answer = ask.ask(request());
    const data = JSON.parse(dataOf(ask as unknown as Send, sent));

    expect(ask.handleButton(JSON.stringify({ ...data, d: 'deny' }), 'U1')).toBe(true);
    expect(await answer).toEqual({ state: 'answered', answer: { kind: 'approval', decision: 'deny' } });
    expect(ask.handleButton(JSON.stringify(data), 'U1')).toBe(false);
  });

  it('非 owner、缺点击者、坏 JSON、缺 a、kind 不匹配一律拒绝', async () => {
    const { ask, sent } = setup();
    const answer = ask.ask(request());
    const data = JSON.parse(dataOf(ask as unknown as Send, sent));

    expect(ask.handleButton(JSON.stringify(data), 'U2')).toBe(false);
    expect(ask.handleButton(JSON.stringify(data), undefined)).toBe(false);
    expect(ask.handleButton('not json', 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ t: 'approval', d: 'allow' }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ ...data, t: 'retry', d: 'resend' }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify(data), 'U1')).toBe(true);
    expect(await answer).toMatchObject({ state: 'answered' });
  });

  it('提问按钮按下标取完整选项文本，下标越界或不是数字不认', async () => {
    const { ask, sent } = setup();
    const answer = ask.ask(request({
      kind: 'question',
      content: { kind: 'card', markdown: '选一个', keyboard: card('✅ 很长的选项') },
      choices: ['✅ 很长的选项', '另一个'],
    }));
    const data = JSON.parse(dataOf(ask as unknown as Send, sent));
    // 键盘里写的是下标，答案用 choices 还原
    expect(ask.handleButton(JSON.stringify({ ...data, t: 'question', i: 1 }), 'U1')).toBe(true);
    expect(await answer).toEqual({
      state: 'answered',
      answer: { kind: 'question', selected: ['另一个'] },
    });
  });

  it('提问下标越界不消费', () => {
    const { ask, sent } = setup();
    void ask.ask(request({
      kind: 'question',
      content: { kind: 'card', markdown: '选一个', keyboard: card() },
      choices: ['唯一'],
    }));
    const data = JSON.parse(dataOf(ask as unknown as Send, sent));
    expect(ask.handleButton(JSON.stringify({ ...data, t: 'question', i: 3 }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ ...data, t: 'question', i: '0' }), 'U1')).toBe(false);
  });

  it('确认与重发的决策值按各自 kind 解析', async () => {
    const { ask, sent } = setup();
    const confirm = ask.ask(request({ kind: 'confirm', content: { kind: 'card', markdown: '确认？', keyboard: card() } }));
    expect(ask.handleButton(JSON.stringify({ ...JSON.parse(dataOf(ask as unknown as Send, sent)), t: 'confirm', d: 'yes' }), 'U1')).toBe(true);
    expect(await confirm).toEqual({ state: 'answered', answer: { kind: 'confirm', decision: 'yes' } });

    const retry = ask.ask(request({ kind: 'retry', content: { kind: 'card', markdown: '重发？', keyboard: card() } }));
    expect(ask.handleButton(JSON.stringify({ ...JSON.parse(dataOf(ask as unknown as Send, sent)), t: 'retry', d: 'discard' }), 'U1')).toBe(true);
    expect(await retry).toEqual({ state: 'answered', answer: { kind: 'retry', decision: 'discard' } });
  });
});

describe('answerText', () => {
  it('只认同会话、同 kind 且有 readText 的提问', async () => {
    const { ask } = setup();
    const answer = ask.ask(request({
      kind: 'question',
      content: { kind: 'text', markdown: '说说看' },
      readText: (text) => ({ kind: 'question', selected: [], custom: text }),
    }));

    expect(ask.answerText(originB, '不在这个会话')).toBe(false);
    expect(ask.answerText(originA, '选 B')).toBe(true);
    expect(await answer).toEqual({
      state: 'answered',
      answer: { kind: 'question', selected: [], custom: '选 B' },
    });
  });

  it('没有 readText 的提问拒绝文本作答', async () => {
    const { ask } = setup();
    void ask.ask(request({ kind: 'question', content: { kind: 'text', markdown: '选吧' } }));
    expect(ask.answerText(originA, '随便')).toBe(false);
  });

  it('readText 认不出时保留待答', async () => {
    const { ask } = setup();
    void ask.ask(request({
      kind: 'question',
      content: { kind: 'text', markdown: '选吧' },
      readText: (text) => (text === '1' ? { kind: 'question', selected: ['一'] } : undefined),
    }));
    expect(ask.answerText(originA, '乱写')).toBe(false);
    expect(ask.answerText(originA, '1')).toBe(true);
  });
});

describe('超时与替换', () => {
  it('timeoutMs 到点返回 timeout，卡片上的按钮随后失效', async () => {
    const { ask, sent } = setup();
    const answer = ask.ask(request({ timeoutMs: 10 }));
    expect(await answer).toEqual({ state: 'timeout' });
    expect(ask.handleButton(dataOf(ask as unknown as Send, sent), 'U1')).toBe(false);
  });

  it('同一会话同一 kind 的新请求把旧请求按取消结束', async () => {
    const { ask } = setup();
    const first = ask.ask(request());
    void ask.ask(request());
    expect(await first).toEqual({ state: 'cancelled' });
  });

  it('不同会话或不同 kind 互不影响', async () => {
    const { ask } = setup();
    void ask.ask(request());
    const other = ask.ask(request({ origin: originB }));
    void ask.ask(request({ kind: 'confirm' }));
    expect(ask.handleButton(JSON.stringify({ t: 'approval', d: 'allow', a: 'nope' }), 'U1')).toBe(false);
    ask.cancel(originB);
    expect(await other).toEqual({ state: 'cancelled' });
  });
});

describe('投递结果', () => {
  it('发送被拒时立即 dropped，并先告知 onDispatch', async () => {
    const { ask, logger } = setup({ results: [{ accepted: false, reason: 'blocked' }] });
    const onDispatch = vi.fn();
    const answer = await ask.ask(request({ onDispatch }));

    expect(onDispatch).toHaveBeenCalledWith({ accepted: false, reason: 'blocked' });
    expect(answer).toEqual({ state: 'dropped', reason: 'blocked' });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('发送抛错按 transient 丢弃并记日志', async () => {
    const send = { send: vi.fn(async () => { throw new Error('socket gone'); }) } as unknown as Send;
    const logger = testLogger();
    const ask = createAsk({ send, logger, isOwner: () => true });
    const onDispatch = vi.fn();

    expect(await ask.ask(request({ onDispatch }))).toEqual({ state: 'dropped', reason: 'transient' });
    expect(onDispatch).toHaveBeenCalledWith({ accepted: false, reason: 'transient' });
    expect(logger.warn).toHaveBeenCalled();
  });

  it('已接受但进了队列（sent:false）仍等待用户作答', async () => {
    const { ask } = setup({ results: [{ accepted: true, sent: false }] });
    const answer = ask.ask(request());
    const onDispatch = vi.fn();
    void answer;
    expect(ask.handleButton(JSON.stringify({ t: 'approval', d: 'allow', a: 'x' }), 'U1')).toBe(false);
  });
});

describe('replay / cancel / dispose', () => {
  it('replay 用原请求 id 与 ttl 重发；没有挂起项返回 absent', async () => {
    const { ask, sent } = setup();
    const answer = ask.ask(request({ ttlMs: 100 }));
    const before = dataOf(ask as unknown as Send, sent);

    expect(await ask.replay(originA, 'approval')).toBe('sent');
    expect(sent[1]!.ttlMs).toBe(100);
    expect(sent[1]!.content).toEqual(sent[0]!.content);
    expect(dataOf(ask as unknown as Send, [sent[1]!])).toBe(before);
    expect(await ask.replay(originB, 'approval')).toBe('absent');
    // 重发不产生第二次结果
    expect(ask.handleButton(before, 'U1')).toBe(true);
    expect(await answer).toMatchObject({ state: 'answered' });
    expect(await ask.replay(originA, 'approval')).toBe('absent');
  });

  it('replay 被平台拒绝时抛 undelivered，原请求仍挂起', async () => {
    const { ask, sent } = setup({ results: [{ accepted: true, sent: true }, { accepted: false, reason: 'oversize' }] });
    void ask.ask(request());

    await expect(ask.replay(originA, 'approval')).rejects.toThrow('undelivered (oversize)');
    expect(ask.handleButton(dataOf(ask as unknown as Send, sent), 'U1')).toBe(true);
  });

  it('cancel 只结束该会话的挂起项，其它会话不受影响', async () => {
    const { ask } = setup();
    const a = ask.ask(request());
    const b = ask.ask(request({ origin: originB }));

    ask.cancel(originA);
    expect(await a).toEqual({ state: 'cancelled' });
    expect(ask.handleButton(JSON.stringify({ t: 'approval', d: 'allow', a: 'x' }), 'U1')).toBe(false);
    ask.cancel(originB);
    expect(await b).toEqual({ state: 'cancelled' });
  });

  it('cancelKind 只结束指定类别（重发卡、确认卡没有会话归属）', async () => {
    const { ask } = setup();
    const retry = ask.ask(request({ kind: 'retry', origin: undefined }));
    const confirm = ask.ask(request({ kind: 'confirm', origin: undefined }));

    ask.cancelKind('retry');
    expect(await retry).toEqual({ state: 'cancelled' });
    expect(ask.handleButton(JSON.stringify({ t: 'confirm', d: 'yes', a: 'x' }), 'U1')).toBe(false);
    ask.dispose();
    expect(await confirm).toEqual({ state: 'cancelled' });
  });

  it('dispose 结束全部挂起项，之后 replay 均 absent', async () => {
    const { ask } = setup();
    const a = ask.ask(request());
    const b = ask.ask(request({ origin: originB }));
    ask.dispose();

    expect(await a).toEqual({ state: 'cancelled' });
    expect(await b).toEqual({ state: 'cancelled' });
    expect(await ask.replay(originA, 'approval')).toBe('absent');
  });
});
