/**
 * 交互门面：按题句柄的文本作答、按钮配对、超时、放弃、重发与丢弃都在这里，
 * 各功能通道只提内容与选项，不自己维护句柄。
 */
import { describe, it, expect, vi } from 'vitest';
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import { createAsk, type SendCard } from '../../src/platform/ask.ts';

function askAt(
  ask: ReturnType<typeof createAsk>,
  sessionId: string | undefined,
  markdown: string,
  options: Parameters<ReturnType<typeof createAsk>['ask']>[0]['options'],
  multiSelect: boolean,
  allowCustom: boolean,
  ttlMs?: number,
) {
  return ask.ask({
    markdown,
    ...(options === undefined ? {} : { options }),
    multiSelect,
    allowCustom,
    ...(ttlMs === undefined ? {} : { ttlMs }),
  });
}
import type { AskOption, DropReason } from '../../src/features/ports.ts';
import { testLogger } from '../features/test-ask.ts';

interface Sent {
  markdown: string;
  keyboard?: InlineKeyboard;
  ttlMs?: number;
}

const OPTIONS: AskOption[] = [
  { label: '✅ 允许一次', value: 'allow', visitedLabel: '✓ 已允许' },
  { label: '❌ 拒绝', value: 'deny', visitedLabel: '✓ 已拒绝', danger: true },
];

type CardResult = DropReason | undefined | Error;

function setup(opts?: { owner?: string; results?: CardResult[] }) {
  const sent: Sent[] = [];
  const results = [...(opts?.results ?? [])];
  const sendCard: SendCard = vi.fn(async (markdown, keyboard, ttlMs) => {
    sent.push({
      markdown,
      ...(keyboard === undefined ? {} : { keyboard }),
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });
    const result = results.shift();
    if (result instanceof Error) throw result;
    return result;
  });
  const sendText = vi.fn((_markdown: string) => {});
  const logger = testLogger();
  const owner = opts?.owner ?? 'U1';
  const ask = createAsk({ sendCard, sendText, logger, isOwner: (clicker) => clicker === owner });
  return { ask, sent, sendText, logger };
}

const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve));
};

function dataOf(sent: Sent[], index = -1, button = 0): string {
  const keyboard = sent.at(index)!.keyboard as InlineKeyboard;
  const buttons = keyboard.content.rows.flatMap((row) => row.buttons);
  return (buttons[button]!.action as { data: string }).data;
}

const sessionA = 'A';
const sessionB = 'B';

describe('ask 生成卡片', () => {
  it('每个按钮的 data 只带本次请求 id 与选项下标', () => {
    const { ask, sent } = setup();
    void askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);

    const first = JSON.parse(dataOf(sent, 0, 0));
    const second = JSON.parse(dataOf(sent, 0, 1));
    expect(first).toEqual({ a: expect.any(String), i: 0 });
    expect(second).toEqual({ a: first.a, i: 1 });
  });

  it('选项决定按钮 label、visited_label 与 danger 样式', () => {
    const { ask, sent } = setup();
    void askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);
    const keyboard = sent[0]!.keyboard as InlineKeyboard;
    expect(keyboard.content.rows).toHaveLength(1);
    const [allow, deny] = keyboard.content.rows[0]!.buttons;

    expect(allow!.render_data).toMatchObject({ label: '✅ 允许一次', visited_label: '✓ 已允许', style: 1 });
    expect(deny!.render_data).toMatchObject({ label: '❌ 拒绝', visited_label: '✓ 已拒绝', style: 0 });
  });

  it('按钮按内容宽度排布：一行最多两个，放不下就各占一行', () => {
    const { ask, sent } = setup();
    void askAt(ask, sessionA, '选一个', [
      { label: 'A', value: 'a' },
      { label: 'B', value: 'b' },
      { label: 'C', value: 'c' },
    ], false, false);
    void askAt(ask, sessionB, '选一个', [
      { label: '一二三四五六七八', value: 'a' },
      { label: '九十甲乙', value: 'b' },
    ], false, false);

    const short = (sent[0]!.keyboard as InlineKeyboard).content.rows;
    expect(short.map((row) => row.buttons.length)).toEqual([2, 1]);

    const long = (sent[1]!.keyboard as InlineKeyboard).content.rows;
    expect(long.map((row) => row.buttons.length)).toEqual([1, 1]);
  });

  it('没有选项或多选时不发按钮，正文原样发出', () => {
    const { ask, sent } = setup();
    void askAt(ask, sessionA, '说说看', undefined, false, true);
    void askAt(ask, sessionB, '选哪些', OPTIONS, true, false);

    expect(sent[0]!.keyboard).toBeUndefined();
    expect(sent[1]!.keyboard).toBeUndefined();
    expect(sent[0]!.markdown).toBe('说说看');
    expect(sent[1]!.markdown).toBe('选哪些');
  });

  it('ttlMs 透传给发送层', () => {
    const { ask, sent } = setup();
    void askAt(ask, sessionA, '允许执行？', OPTIONS, false, false, 5000);
    expect(sent[0]!.ttlMs).toBe(5000);
  });
});

describe('handleButton', () => {
  it('点中按钮按选项下标结算，只消费一次', async () => {
    const { ask, sent } = setup();
    const handle = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);
    const data = dataOf(sent);

    expect(ask.handleButton(data, 'U1')).toBe(true);
    expect(await handle.response).toEqual({ state: 'answered', answer: { values: ['allow'] } });
    expect(ask.handleButton(data, 'U1')).toBe(false);
  });

  it('非 owner、缺点击者、坏 JSON、缺 a、下标非法一律拒绝', async () => {
    const { ask, sent } = setup();
    const handle = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);
    const data = JSON.parse(dataOf(sent));

    expect(ask.handleButton(JSON.stringify(data), 'U2')).toBe(false);
    expect(ask.handleButton(JSON.stringify(data), undefined)).toBe(false);
    expect(ask.handleButton('not json', 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ i: 0 }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ a: data.a, i: 9 }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ a: data.a, i: '0' }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify(data), 'U1')).toBe(true);
    expect(await handle.response).toMatchObject({ state: 'answered' });
  });
});

describe('submit：文本作答', () => {
  it('每道题的句柄独立：只结算被提交的那一道', async () => {
    const { ask } = setup();
    const first = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);
    const second = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);

    expect(first.submit('1')).toBe('consumed');
    expect(await first.response).toEqual({ state: 'answered', answer: { values: ['allow'] } });

    let settled = false;
    void second.response.then(() => { settled = true; });
    await flush();
    expect(settled).toBe(false);
    expect(second.submit('2')).toBe('consumed');
    expect(await second.response).toEqual({ state: 'answered', answer: { values: ['deny'] } });
  });

  it('不允许自由文本时认不出的输入被回绝，题目继续等', async () => {
    const { ask, sendText } = setup();
    const handle = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);

    expect(handle.submit('随便聊聊')).toBe('consumed');
    expect(sendText).toHaveBeenCalledWith('❌ 这个问题不支持文本回答');

    let settled = false;
    void handle.response.then(() => { settled = true; });
    await flush();
    expect(settled).toBe(false);
    expect(handle.submit('2')).toBe('consumed');
    expect(await handle.response).toEqual({ state: 'answered', answer: { values: ['deny'] } });
  });

  it('完整 label 忽略大小写', async () => {
    const { ask } = setup();
    const options: AskOption[] = [{ label: 'Approve', value: 'allow' }];
    const handle = askAt(ask, sessionA, '允许执行？', options, false, false);
    expect(handle.submit('approve')).toBe('consumed');
    expect(await handle.response).toEqual({ state: 'answered', answer: { values: ['allow'] } });
  });

  it('允许自由文本也先按选项认，认不出才当自定义回答', async () => {
    const { ask } = setup();
    const byNumber = askAt(ask, sessionA, '选一个', OPTIONS, false, true);
    expect(byNumber.submit('1')).toBe('consumed');
    expect(await byNumber.response).toEqual({ state: 'answered', answer: { values: ['allow'] } });

    const custom = askAt(ask, sessionA, '选一个', OPTIONS, false, true);
    expect(custom.submit('选 B')).toBe('consumed');
    expect(await custom.response).toEqual({ state: 'answered', answer: { values: [], custom: '选 B' } });
  });

  it('多选认数字列表（含全角与分隔符）并按编号取选项值', async () => {
    const { ask } = setup();
    const handle = askAt(ask, sessionA, '选哪些', OPTIONS, true, false);
    expect(handle.submit('１，２')).toBe('consumed');
    expect(await handle.response).toEqual({ state: 'answered', answer: { values: ['allow', 'deny'] } });
  });

  it('单选不接受多个编号，越界不结算', async () => {
    const { ask, sendText } = setup();
    const handle = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);
    expect(handle.submit('1,2')).toBe('consumed');
    expect(handle.submit('9')).toBe('consumed');
    expect(sendText).toHaveBeenCalledTimes(2);
    let settled = false;
    void handle.response.then(() => { settled = true; });
    await flush();
    expect(settled).toBe(false);
    expect(handle.submit('1')).toBe('consumed');
    expect(await handle.response).toEqual({ state: 'answered', answer: { values: ['allow'] } });
  });

  it('没有选项时按是否允许自由文本处理', async () => {
    const { ask, sendText } = setup();
    const open = askAt(ask, sessionA, '说说看', undefined, false, true);
    expect(open.submit('   ')).toBe('empty');
    expect(open.submit('选 B')).toBe('consumed');
    expect(await open.response).toEqual({ state: 'answered', answer: { values: [], custom: '选 B' } });

    const closed = askAt(ask, sessionA, '说说看', undefined, false, false);
    expect(closed.submit('选 B')).toBe('consumed');
    expect(sendText).toHaveBeenCalledWith('❌ 这个问题不支持文本回答');
  });

  it('空文本返回 empty，已结束的题返回 closed，均不消费输入', async () => {
    const { ask, sendText } = setup();
    const handle = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);
    expect(handle.submit('   ')).toBe('empty');
    expect(handle.submit('1')).toBe('consumed');
    await handle.response;
    expect(handle.submit('2')).toBe('closed');
    expect(sendText).not.toHaveBeenCalled();
  });
});

describe('超时、放弃与多题并存', () => {
  it('ttlMs 到点返回 timeout，卡片上的按钮与文本随后失效', async () => {
    const { ask, sent } = setup();
    const handle = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false, 10);
    expect(await handle.response).toEqual({ state: 'timeout' });
    expect(ask.handleButton(dataOf(sent), 'U1')).toBe(false);
    expect(handle.submit('1')).toBe('closed');
  });

  it('放弃只结束自己的句柄，同会话的其它题不受影响', async () => {
    const { ask, sent } = setup();
    const first = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);
    const second = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);

    first.abandon();
    expect(await first.response).toEqual({ state: 'cancelled' });
    expect(ask.handleButton(dataOf(sent, 0), 'U1')).toBe(false);

    expect(ask.handleButton(dataOf(sent, 1), 'U1')).toBe(true);
    expect(await second.response).toEqual({ state: 'answered', answer: { values: ['allow'] } });
  });

  it('没有会话归属的提问也各自独立', async () => {
    const { ask, sent } = setup();
    const first = askAt(ask, undefined, '确认？', OPTIONS, false, false);
    const second = askAt(ask, undefined, '再确认？', OPTIONS, false, false);

    expect(ask.handleButton(dataOf(sent, 0), 'U1')).toBe(true);
    expect(await first.response).toMatchObject({ state: 'answered' });
    let settled = false;
    void second.response.then(() => { settled = true; });
    await flush();
    expect(settled).toBe(false);
    second.abandon();
    expect(await second.response).toEqual({ state: 'cancelled' });
  });
});

describe('投递结果', () => {
  it('发送被拒时按没问成结束，不记日志', async () => {
    const { ask, logger } = setup({ results: ['blocked'] });
    const handle = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);

    expect(await handle.response).toEqual({ state: 'not-asked' });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('发送抛错按没问成结束并记日志', async () => {
    const logger = testLogger();
    const ask = createAsk({
      sendCard: vi.fn(async () => { throw new Error('socket gone'); }),
      sendText: vi.fn(),
      logger,
      isOwner: () => true,
    });

    expect(await askAt(ask, sessionA, '允许执行？', OPTIONS, false, false).response).toEqual({ state: 'not-asked' });
    expect(logger.warn).toHaveBeenCalled();
  });

  it('已接受（含进了队列）仍等待用户作答', async () => {
    const { ask, sent } = setup({ results: [undefined] });
    const handle = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);
    expect(ask.handleButton(dataOf(sent), 'U1')).toBe(true);
    expect(await handle.response).toEqual({ state: 'answered', answer: { values: ['allow'] } });
  });
});

describe('replay / dispose', () => {
  it('replay 用原请求 id 与 ttl 重发，不产生第二次结果', async () => {
    const { ask, sent } = setup();
    const handle = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false, 100);
    const before = dataOf(sent);

    handle.replay();
    await flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.ttlMs).toBe(100);
    expect({ markdown: sent[1]!.markdown, keyboard: sent[1]!.keyboard })
      .toEqual({ markdown: sent[0]!.markdown, keyboard: sent[0]!.keyboard });
    expect(dataOf(sent, 1)).toBe(before);

    expect(ask.handleButton(before, 'U1')).toBe(true);
    expect(await handle.response).toMatchObject({ state: 'answered' });

    handle.replay();
    await flush();
    expect(sent).toHaveLength(2);
  });

  it('replay 被平台拒绝时告知原因，原题仍挂起', async () => {
    const { ask, sent, sendText } = setup({ results: [undefined, 'oversize'] });
    const handle = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);

    handle.replay();
    await flush();

    expect(sendText).toHaveBeenCalledWith('❌ 回放失败：内容超过长度上限');
    expect(ask.handleButton(dataOf(sent), 'U1')).toBe(true);
    expect(await handle.response).toMatchObject({ state: 'answered' });
  });

  it('replay 发送抛错时告知卡片没能发出，原题仍挂起', async () => {
    const { ask, sent, sendText, logger } = setup({ results: [undefined, new Error('socket gone')] });
    const handle = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);

    handle.replay();
    await flush();

    expect(sendText).toHaveBeenCalledWith('❌ 回放失败：卡片没能发出');
    expect(logger.warn).toHaveBeenCalled();
    expect(ask.handleButton(dataOf(sent), 'U1')).toBe(true);
    expect(await handle.response).toMatchObject({ state: 'answered' });
  });

  it('dispose 结束全部挂起项，之后 replay 不再发送', async () => {
    const { ask, sent } = setup();
    const a = askAt(ask, sessionA, '允许执行？', OPTIONS, false, false);
    const b = askAt(ask, sessionB, '允许执行？', OPTIONS, false, false);
    ask.dispose();

    expect(await a.response).toEqual({ state: 'cancelled' });
    expect(await b.response).toEqual({ state: 'cancelled' });
    a.replay();
    await flush();
    expect(sent).toHaveLength(2);
    expect(ask.handleButton(dataOf(sent, 0), 'U1')).toBe(false);
  });
});
