/**
 * 交互门面：请求 id 的注入与配对、文本作答、超时、重发、取消与丢弃都在这里，
 * 各功能通道只提内容与选项，不自己维护句柄。
 */
import { describe, it, expect, vi } from 'vitest';
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import { createAsk, type SendCard } from '../../src/transport/ask.ts';
import type { AskOption, DropReason } from '../../src/features/ports.ts';
import { testLogger } from '../features/test-ask.ts';

interface Sent {
  sessionId: string | undefined;
  markdown: string;
  keyboard?: InlineKeyboard;
  ttlMs?: number;
}

const OPTIONS: AskOption[] = [
  { label: '✅ 允许一次', value: 'allow', visitedLabel: '✓ 已允许' },
  { label: '❌ 拒绝', value: 'deny', visitedLabel: '✓ 已拒绝', danger: true },
];

function setup(opts?: { owner?: string; results?: Array<DropReason | undefined> }) {
  const sent: Sent[] = [];
  const results = [...(opts?.results ?? [])];
  const sendCard: SendCard = vi.fn(async (sessionId, markdown, keyboard, ttlMs) => {
    sent.push({
      sessionId,
      markdown,
      ...(keyboard === undefined ? {} : { keyboard }),
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });
    return results.shift();
  });
  const logger = testLogger();
  const owner = opts?.owner ?? 'U1';
  const ask = createAsk({ sendCard, logger, isOwner: (clicker) => clicker === owner });
  return { ask, sendCard, sent, logger };
}

function dataOf(sent: Sent[], index = -1, button = 0): string {
  const keyboard = sent.at(index)!.keyboard as InlineKeyboard;
  const buttons = keyboard.content.rows.flatMap((row) => row.buttons);
  return (buttons[button]!.action as { data: string }).data;
}

const sessionA = 'A';
const sessionB = 'B';

describe('ask 生成卡片', () => {
  it('每个按钮的 data 只带本次请求 id 与选项下标', async () => {
    const { ask, sent } = setup();
    void ask.ask(sessionA, '允许执行？', OPTIONS, false);

    const first = JSON.parse(dataOf(sent, 0, 0));
    const second = JSON.parse(dataOf(sent, 0, 1));
    expect(first).toEqual({ a: expect.any(String), i: 0 });
    expect(second).toEqual({ a: first.a, i: 1 });
  });

  it('选项决定按钮 label、visited_label 与 danger 样式', async () => {
    const { ask, sent } = setup();
    void ask.ask(sessionA, '允许执行？', OPTIONS, false);
    const keyboard = sent[0]!.keyboard as InlineKeyboard;
    expect(keyboard.content.rows).toHaveLength(1);
    const [allow, deny] = keyboard.content.rows[0]!.buttons;

    expect(allow!.render_data).toMatchObject({ label: '✅ 允许一次', visited_label: '✓ 已允许', style: 1 });
    expect(deny!.render_data).toMatchObject({ label: '❌ 拒绝', visited_label: '✓ 已拒绝', style: 0 });
  });

  it('按钮按内容宽度排布：一行最多两个，放不下就各占一行', async () => {
    const { ask, sent } = setup();
    void ask.ask(sessionA, '选一个', [
      { label: 'A', value: 'a' },
      { label: 'B', value: 'b' },
      { label: 'C', value: 'c' },
    ], false);
    void ask.ask(sessionB, '选一个', [
      { label: '一二三四五六七八', value: 'a' },
      { label: '九十甲乙', value: 'b' },
    ], false);

    const short = (sent[0]!.keyboard as InlineKeyboard).content.rows;
    expect(short.map((row) => row.buttons.length)).toEqual([2, 1]);

    const long = (sent[1]!.keyboard as InlineKeyboard).content.rows;
    expect(long.map((row) => row.buttons.length)).toEqual([1, 1]);
  });

  it('没有选项或多选时不发按钮，正文原样发出', async () => {
    const { ask, sent } = setup();
    void ask.ask(sessionA, '说说看', undefined, false);
    void ask.ask(sessionB, '选哪些', OPTIONS, true);

    expect(sent[0]!.keyboard).toBeUndefined();
    expect(sent[1]!.keyboard).toBeUndefined();
    expect(sent[0]!.markdown).toBe('说说看');
    expect(sent[1]!.sessionId).toBe(sessionB);
  });

  it('ttlMs 透传给发送层', async () => {
    const { ask, sent } = setup();
    void ask.ask(sessionA, '允许执行？', OPTIONS, false, 5000);
    expect(sent[0]!.ttlMs).toBe(5000);
  });
});

describe('handleButton', () => {
  it('点中按钮按选项下标结算，只消费一次', async () => {
    const { ask, sent } = setup();
    const answer = ask.ask(sessionA, '允许执行？', OPTIONS, false);
    const data = dataOf(sent);

    expect(ask.handleButton(data, 'U1')).toBe(true);
    expect(await answer).toEqual({ state: 'answered', answer: { values: ['allow'] } });
    expect(ask.handleButton(data, 'U1')).toBe(false);
  });

  it('非 owner、缺点击者、坏 JSON、缺 a、下标非法一律拒绝', async () => {
    const { ask, sent } = setup();
    const answer = ask.ask(sessionA, '允许执行？', OPTIONS, false);
    const data = JSON.parse(dataOf(sent));

    expect(ask.handleButton(JSON.stringify(data), 'U2')).toBe(false);
    expect(ask.handleButton(JSON.stringify(data), undefined)).toBe(false);
    expect(ask.handleButton('not json', 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ i: 0 }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ a: data.a, i: 9 }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ a: data.a, i: '0' }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify(data), 'U1')).toBe(true);
    expect(await answer).toMatchObject({ state: 'answered' });
  });
});

describe('answerText', () => {
  it('带选项时认编号与完整 label，无关文本保留待答', async () => {
    const { ask } = setup();
    const answer = ask.ask(sessionA, '允许执行？', OPTIONS, false);

    expect(ask.answerText(sessionB, '1')).toBe(false);
    expect(ask.answerText(sessionA, '随便聊聊')).toBe(false);
    expect(ask.answerText(sessionA, '2')).toBe(true);
    expect(await answer).toEqual({ state: 'answered', answer: { values: ['deny'] } });
  });

  it('完整 label 忽略大小写', async () => {
    const { ask } = setup();
    const options: AskOption[] = [{ label: 'Approve', value: 'allow' }];
    const answer = ask.ask(sessionA, '允许执行？', options, false);
    expect(ask.answerText(sessionA, 'approve')).toBe(true);
    expect(await answer).toEqual({ state: 'answered', answer: { values: ['allow'] } });
  });

  it('多选认数字列表并按编号取选项值', async () => {
    const { ask } = setup();
    const answer = ask.ask(sessionA, '选哪些', OPTIONS, true);
    expect(ask.answerText(sessionA, '1, 2')).toBe(true);
    expect(await answer).toEqual({ state: 'answered', answer: { values: ['allow', 'deny'] } });
  });

  it('单选不接受多个编号，越界不结算', async () => {
    const { ask } = setup();
    void ask.ask(sessionA, '允许执行？', OPTIONS, false);
    expect(ask.answerText(sessionA, '1,2')).toBe(false);
    expect(ask.answerText(sessionA, '9')).toBe(false);
    expect(ask.answerText(sessionA, '1')).toBe(true);
  });

  it('没有选项时任意非空文本作为自定义回答', async () => {
    const { ask } = setup();
    const answer = ask.ask(sessionA, '说说看', undefined, false);
    expect(ask.answerText(sessionA, '   ')).toBe(false);
    expect(ask.answerText(sessionA, '选 B')).toBe(true);
    expect(await answer).toEqual({ state: 'answered', answer: { values: [], custom: '选 B' } });
  });
});

describe('超时与替换', () => {
  it('ttlMs 到点返回 timeout，卡片上的按钮随后失效', async () => {
    const { ask, sent } = setup();
    const answer = ask.ask(sessionA, '允许执行？', OPTIONS, false, 10);
    expect(await answer).toEqual({ state: 'timeout' });
    expect(ask.handleButton(dataOf(sent), 'U1')).toBe(false);
  });

  it('同一会话的新提问把旧提问按取消结束，不同会话互不影响', async () => {
    const { ask } = setup();
    const first = ask.ask(sessionA, '允许执行？', OPTIONS, false);
    const other = ask.ask(sessionB, '允许执行？', OPTIONS, false);
    void ask.ask(sessionA, '换一个问题', OPTIONS, false);

    expect(await first).toEqual({ state: 'cancelled' });
    ask.cancel(sessionB);
    expect(await other).toEqual({ state: 'cancelled' });
  });

  it('没有会话归属的提问共用一个槽位', async () => {
    const { ask } = setup();
    const first = ask.ask(undefined, '确认？', OPTIONS, false);
    void ask.ask(undefined, '再确认？', OPTIONS, false);
    expect(await first).toEqual({ state: 'cancelled' });
  });
});

describe('投递结果', () => {
  it('发送被拒时按没问成结束，不记日志', async () => {
    const { ask, logger } = setup({ results: ['blocked'] });
    const answer = await ask.ask(sessionA, '允许执行？', OPTIONS, false);

    expect(answer).toEqual({ state: 'not-asked' });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('发送抛错按没问成结束并记日志', async () => {
    const logger = testLogger();
    const ask = createAsk({
      sendCard: vi.fn(async () => { throw new Error('socket gone'); }),
      logger,
      isOwner: () => true,
    });

    expect(await ask.ask(sessionA, '允许执行？', OPTIONS, false)).toEqual({ state: 'not-asked' });
    expect(logger.warn).toHaveBeenCalled();
  });

  it('已接受（含进了队列）仍等待用户作答', async () => {
    const { ask, sent } = setup({ results: [undefined] });
    const answer = ask.ask(sessionA, '允许执行？', OPTIONS, false);
    expect(ask.handleButton(dataOf(sent), 'U1')).toBe(true);
    expect(await answer).toEqual({ state: 'answered', answer: { values: ['allow'] } });
  });
});

describe('replay / cancel / dispose', () => {
  it('replay 用原请求 id 与 ttl 重发；没有挂起项返回 absent', async () => {
    const { ask, sent } = setup();
    const answer = ask.ask(sessionA, '允许执行？', OPTIONS, false, 100);
    const before = dataOf(sent);

    expect(await ask.replay(sessionA)).toBe('sent');
    expect(sent[1]!.ttlMs).toBe(100);
    expect({ markdown: sent[1]!.markdown, keyboard: sent[1]!.keyboard })
      .toEqual({ markdown: sent[0]!.markdown, keyboard: sent[0]!.keyboard });
    expect(dataOf(sent, 1)).toBe(before);
    expect(await ask.replay(sessionB)).toBe('absent');
    // 重发不产生第二次结果
    expect(ask.handleButton(before, 'U1')).toBe(true);
    expect(await answer).toMatchObject({ state: 'answered' });
    expect(await ask.replay(sessionA)).toBe('absent');
  });

  it('replay 被平台拒绝时抛 undelivered，原请求仍挂起', async () => {
    const { ask, sent } = setup({ results: [undefined, 'oversize'] });
    void ask.ask(sessionA, '允许执行？', OPTIONS, false);

    await expect(ask.replay(sessionA)).rejects.toThrow('undelivered (oversize)');
    expect(ask.handleButton(dataOf(sent), 'U1')).toBe(true);
  });

  it('cancel 只结束该会话的挂起项', async () => {
    const { ask } = setup();
    const a = ask.ask(sessionA, '允许执行？', OPTIONS, false);
    const b = ask.ask(sessionB, '允许执行？', OPTIONS, false);

    ask.cancel(sessionA);
    expect(await a).toEqual({ state: 'cancelled' });
    ask.cancel(sessionB);
    expect(await b).toEqual({ state: 'cancelled' });
  });

  it('cancel(undefined) 只结束没有会话归属的卡片', async () => {
    const { ask, sent } = setup();
    const confirm = ask.ask(undefined, '确认？', OPTIONS, false);
    const session = ask.ask(sessionA, '允许执行？', OPTIONS, false);

    ask.cancel(undefined);
    expect(await confirm).toEqual({ state: 'cancelled' });
    expect(ask.handleButton(dataOf(sent, 0), 'U1')).toBe(false);
    expect(ask.handleButton(dataOf(sent, 1), 'U1')).toBe(true);
    expect(await session).toMatchObject({ state: 'answered' });
  });

  it('dispose 结束全部挂起项，之后 replay 均 absent', async () => {
    const { ask } = setup();
    const a = ask.ask(sessionA, '允许执行？', OPTIONS, false);
    const b = ask.ask(sessionB, '允许执行？', OPTIONS, false);
    ask.dispose();

    expect(await a).toEqual({ state: 'cancelled' });
    expect(await b).toEqual({ state: 'cancelled' });
    expect(await ask.replay(sessionA)).toBe('absent');
  });
});
