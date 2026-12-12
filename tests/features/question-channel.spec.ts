import { describe, it, expect, vi } from 'vitest';
import type { InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import {
  QuestionChannel,
  type UserQuestion,
  type UserQuestionRequest,
  type UserQuestionResult,
  type QuestionSessionRecordLike,
} from '../../src/features/question-channel.ts';
import { buildKeyboard, formatQuestion } from '../../src/features/question-renderer.ts';
import { parseAnswer } from '../../src/features/answer-parser.ts';
import type { ChatScope, Logger, ReplyTarget } from '../../src/types.ts';
import type { ChannelSender } from '../../src/transport/send.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface SentMessage {
  text: string;
  opts?: { keyboard?: unknown };
  session?: string;
}

/** 发送端口的最小替身：键盘被拒时按端口约定改发兜底正文 */
function createSender(sent: SentMessage[], opts?: { failKeyboard?: boolean }): ChannelSender {
  return {
    sendText: vi.fn(async (text: string, session?: string) => {
      sent.push({ text, session });
      return { state: 'delivered' as const };
    }),
    sendCard: vi.fn(async (
      text: string,
      keyboard: Parameters<ChannelSender['sendCard']>[1],
      session?: string,
      fallback?: string,
    ) => {
      if (opts?.failKeyboard) {
        if (fallback === undefined) return { state: 'undelivered' as const, reason: 'blocked' as const };
        sent.push({ text: fallback, opts: undefined, session });
        return { state: 'delivered' as const, degraded: 'keyboard' as const };
      }
      sent.push({ text, opts: { keyboard }, session });
      return { state: 'delivered' as const };
    }),
  };
}

const sessionKey = (scope: ChatScope, peerId: string): string => `qqterm:app:${scope}:${peerId}`;

function makeRecord(sessionId: string, scope: ChatScope = 'c2c'): QuestionSessionRecordLike {
  return { sessionId, scope };
}

function createManager(opts?: {
  findBySessionId?: (id: string) => QuestionSessionRecordLike | undefined;
  getSessionRecord?: (scope: ChatScope, peerId: string) => QuestionSessionRecordLike | undefined;
  isCurrentSession?: (id: string) => boolean;
  sessionTitle?: (id: string) => string | undefined;
}) {
  return {
    findBySessionId: opts?.findBySessionId ?? (() => undefined),
    // 默认按 scope+peerId 派生会话 id 反查，与 startAsk 的 key 生成保持一致
    getSessionRecord: opts?.getSessionRecord ?? ((scope: ChatScope, peerId: string) => makeRecord(sessionKey(scope, peerId), scope)),
    isCurrentSession: opts?.isCurrentSession ?? (() => true),
    sessionTitle: opts?.sessionTitle ?? (() => undefined),
  };
}

function startAsk(
  ch: QuestionChannel,
  scope: ChatScope,
  peerId: string,
  questions: UserQuestion[],
  signal?: AbortSignal,
): Promise<UserQuestionResult> {
  const key = sessionKey(scope, peerId);
  const request: UserQuestionRequest = { questions, ...(signal ? { signal } : {}) };
  return ch.askViaQQ(makeRecord(key, scope), request);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const q2 = (id = 'q'): UserQuestion => ({ id, question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] });

describe('formatQuestion', () => {
  it('renders numbered options with description, no hint', () => {
    const q: UserQuestion = {
      id: 'q',
      question: '选哪个？',
      options: [{ label: 'A', description: '描述A' }, { label: 'B' }],
    };
    const text = formatQuestion(q, false);
    expect(text.startsWith('**❓ 需要你的回答**\n\n选哪个？')).toBe(true);
    expect(text).toContain('1. A · 描述A');
    expect(text).toContain('2. B');
    // 没有按钮也不写提示，只留一个「回答」入口（需要 sessionId 才能拼链接）
    expect(text).not.toContain('💡');
    expect(text).not.toContain('回答编号');
  });

  it('有 header 时用它当标题，问题开头的空行被去掉', () => {
    const q: UserQuestion = { id: 'q', header: '登录方式', question: '\n\n用哪个账号？', options: [{ label: 'A' }] };
    const text = formatQuestion(q, true);

    expect(text.startsWith('**❓ 登录方式**\n\n用哪个账号？')).toBe(true);
    expect(text).not.toContain('**登录方式**');
  });

  it('有按钮时提示点按钮并给「直接回复」入口，当前会话同样给', () => {
    const text = formatQuestion(q2(), true, 'session-04de1556');
    expect(text).toContain('👇 点击下方按钮选择 · 或者');
    expect(text).toContain('show="直接回复"');
    expect(text).not.toContain('show="切换"');
  });

  it('没有会话上下文时只留纯文本的按钮提示', () => {
    expect(formatQuestion(q2(), true)).toContain('> 👇 点击下方按钮选择 · 或者直接回复');
  });

  it('多选只标可多选，不给提示', () => {
    const q: UserQuestion = { id: 'q', question: '选哪些？', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true };
    const text = formatQuestion(q, false, 'session-04de1556');
    expect(text).toContain('选哪些？（可多选）');
    expect(text).not.toContain('💡');
  });

  it('无按钮时只给回答入口，不塞 [#id]', () => {
    const text = formatQuestion(q2(), false, 'session-04de1556');
    expect(text).not.toContain('[#');
    expect(text).toContain('show="回答"');
    expect(text).not.toContain('show="切换"');
    expect(text).toContain('\n\n<qqbot-cmd-input');
    expect(text).not.toContain('> <qqbot-cmd-input');
  });

  it('带按钮时引导点按钮，同时留「直接回复」链接', () => {
    const text = formatQuestion(q2(), true, 'session-04de1556');
    expect(text).toContain('👇 点击下方按钮选择');
    expect(text).not.toContain('> 👇 点击下方按钮选择');
    expect(text).toContain('show="直接回复"');
    expect(text).not.toContain('show="直接回答"');
    expect(text).not.toContain('show="切换"');
  });

  it('多选没有按钮：只给回答入口，不写提示', () => {
    const q: UserQuestion = { id: 'q', question: '选哪些？', options: [{ label: 'A' }], multiSelect: true };
    const text = formatQuestion(q, false, 'session-04de1556');
    expect(text).toContain('show="回答"');
    expect(text).not.toContain('💡');
  });

  it('不标来源行，无按钮时同样给回答入口', () => {
    const text = formatQuestion(q2(), false, 'session-04de1556');
    expect(text.startsWith('> `#')).toBe(false);
    expect(text).not.toContain('[#');
    expect(text).toContain('show="回答"');
    expect(text).not.toContain('show="切换"');
  });
});

describe('buildKeyboard', () => {
  it('lays out each option on its own row', () => {
    const kb = buildKeyboard(q2(), 'sess-qq');
    expect(kb?.content.rows).toHaveLength(2);
    expect(kb?.content.rows[0]?.buttons).toHaveLength(1);
    expect(kb?.content.rows[1]?.buttons).toHaveLength(1);
    const btn = kb?.content.rows[0]?.buttons[0];
    expect(btn?.action.type).toBe(1);
    expect(btn?.action.permission.type).toBe(2);
    // 保留 click_limit=1（每人限点一次，与 openclaw 对齐）
    expect(btn?.action.click_limit).toBe(1);
    expect(btn?.render_data.label).toBe('A');
    expect(btn?.render_data.visited_label).toBe('✓ 已选');
    // button_data 同时编码 question.id 与选项下标，供 handleInteraction 校验归属题
    expect(btn?.id).toBe('q-q-opt-0');
    expect(JSON.parse(btn!.action.data)).toEqual({ t: 'question', s: 'sess-qq', q: 'q', i: 0 });
  });

  it('puts every option on its own row', () => {
    const opts = [{ label: 'A' }, { label: 'B' }, { label: 'C' }, { label: 'D' }, { label: 'E' }];
    const kb = buildKeyboard({ id: 'q', question: 't', options: opts }, 'sess-qq');
    expect(kb?.content.rows).toHaveLength(5);
    expect(kb?.content.rows.every((row) => row.buttons.length === 1)).toBe(true);
    expect(JSON.parse(kb!.content.rows[4]!.buttons[0]!.action.data)).toEqual({ t: 'question', s: 'sess-qq', q: 'q', i: 4 });
  });

  it('returns undefined for multi-select or no-options', () => {
    expect(buildKeyboard({ ...q2(), multiSelect: true }, 'sess-qq')).toBeUndefined();
    expect(buildKeyboard({ id: 'q', question: 't' }, 'sess-qq')).toBeUndefined();
  });

  it('非当前会话也只在键盘里放选项，不另加动作行', () => {
    const kb = buildKeyboard(q2(), 'session-04de1556');
    expect(kb?.content.rows).toHaveLength(2);
    expect(kb?.content.rows.every((row) => row.buttons.every((b) => b.action.type === 1))).toBe(true);
  });
});

describe('parseAnswer', () => {
  it('maps numbers to option labels', () => {
    expect(parseAnswer(q2(), '2')).toEqual({ id: 'q', selected: ['B'] });
  });

  it('supports multi-select numbers', () => {
    const q: UserQuestion = { id: 'q', question: 't', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multiSelect: true };
    expect(parseAnswer(q, '1,3')).toEqual({ id: 'q', selected: ['A', 'C'] });
  });

  it('falls back to custom for free text and out-of-range', () => {
    expect(parseAnswer(q2(), '9')).toEqual({ id: 'q', selected: [], custom: '9' });
    expect(parseAnswer(q2(), '自定义')).toEqual({ id: 'q', selected: [], custom: '自定义' });
  });

  it('no options → custom', () => {
    expect(parseAnswer({ id: 'q', question: 't' }, '小明')).toEqual({ id: 'q', selected: [], custom: '小明' });
  });
});

describe('QuestionChannel.tryAnswer', () => {
  it('resolves single-question and consumes the message', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U1', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('advances multi-question one by one', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const q1: UserQuestion = { id: 'a', question: '问题1', options: [{ label: 'A1' }, { label: 'B1' }] };
    const q2b: UserQuestion = { id: 'b', question: '问题2', options: [{ label: 'A2' }, { label: 'B2' }] };
    const p = startAsk(ch, 'c2c', 'U1', [q1, q2b]);
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('问题1');

    expect(ch.tryAnswer('c2c', 'U1', '1')).toBe(true);
    await sleep(20);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain('问题2');

    expect(ch.tryAnswer('c2c', 'U1', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'a', selected: ['A1'] }, { id: 'b', selected: ['B2'] }] });
  });

  it('ignores empty text and returns false when no pending question', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    expect(ch.tryAnswer('c2c', 'nobody', '1')).toBe(false);

    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U1', '')).toBe(false);
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });
});

describe('QuestionChannel.askViaQQ', () => {
  it('attaches keyboard for single-select', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(sent[0]?.opts?.keyboard).toBeDefined();
    expect(sent[0]?.text).toContain('点击下方按钮选择');
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });

  it('falls back to plain text when keyboard send fails', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent, { failKeyboard: true }), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.opts).toBeUndefined();
    expect(sent[0]?.text).toContain('show="回答"');
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });

  it('does not reject when the question cannot be delivered yet: keeps it pending for replay', async () => {
    let down = true;
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(
      createManager(),
      {
        sendText: vi.fn(async () => ({ state: 'delivered' as const })),
        sendCard: vi.fn(async (
          text: string,
          keyboard: Parameters<ChannelSender['sendCard']>[1],
          session?: string,
        ) => {
          if (down) throw new Error('network down');
          sent.push({ text, opts: { keyboard }, session });
          return { state: 'delivered' as const };
        }),
      },
      { askTimeoutMs: 60_000, access: { owner: 'U1' } },
      createLogger(),
    );
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    p.catch(() => {});
    await sleep(20);
    expect(sent).toHaveLength(0);

    down = false;
    await ch.replayUndelivered();
    expect(sent).toHaveLength(1);

    ch.tryAnswer('c2c', 'U1', '1');
    await expect(p).resolves.toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
  });

  it('rejects on abort signal', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const ac = new AbortController();
    const p = startAsk(ch, 'c2c', 'U1', [q2()], ac.signal);
    await sleep(20);
    ac.abort();
    await expect(p).rejects.toThrow('aborted');
  });

  it('supersedes a previous pending question for the same session', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p1 = startAsk(ch, 'c2c', 'U1', [q2()]);
    p1.catch(() => {});
    await sleep(20);
    const p2 = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    await expect(p1).rejects.toThrow('superseded');
    ch.tryAnswer('c2c', 'U1', '1');
    await p2;
  });

  it('times out and rejects when the user never answers', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 20, access: { owner: 'U1' } }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    p.catch(() => {}); // 抑制超时 reject 早于断言挂 handler 的 unhandled rejection
    await sleep(80);
    await expect(p).rejects.toThrow('timed out');
    expect(sent.some((s) => s.text.includes('超时'))).toBe(true);
  });

  it('askTimeoutMs=0 不自动超时', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 0, access: { owner: 'U1' } }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    const settled = p.then(() => 'resolved', () => 'rejected');
    const raced = await Promise.race([settled, sleep(80).then(() => 'pending')]);
    expect(raced).toBe('pending');
    expect(sent.some((s) => s.text.includes('超时'))).toBe(false);
  });
});

describe('QuestionChannel.handleInteraction', () => {
  function makeEvent(data: string | undefined, peer: { user?: string }): InteractionEvent {
    return {
      id: 'i1',
      type: 1,
      version: 1,
      ...(peer.user ? { user_openid: peer.user } : {}),
      data: { type: 1, resolved: { ...(data !== undefined ? { button_data: data } : {}) } },
    } as InteractionEvent;
  }

  it('answers a c2c question by button click', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', s: sessionKey('c2c', 'U1'), q: 'q', i: 1 }), { user: 'U1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('ignores clicks without user_openid', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', s: sessionKey('c2c', 'U1'), q: 'q', i: 0 }), {}))).toBe(false);
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });

  it('resolves with the full original label for truncated buttons', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const long = '这是一个非常非常长的选项标签超过十八个字符的限制了吧';
    const p = startAsk(ch, 'c2c', 'U1', [{ id: 'q', question: 't', options: [{ label: long }] }]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', s: sessionKey('c2c', 'U1'), q: 'q', i: 0 }), { user: 'U1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: [long] }] });
  });

  it('rejects malformed or stale clicks without consuming the question', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p = startAsk(ch, 'c2c', 'U2', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent('not-json', { user: 'U2' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', s: sessionKey('c2c', 'U2'), q: 'q', i: 9 }), { user: 'U2' }))).toBe(false);
    // 旧题按钮：q 不等于当前题 id，忽略
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', s: sessionKey('c2c', 'U2'), q: 'other', i: 0 }), { user: 'U2' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', s: sessionKey('c2c', 'U2'), q: 'q', i: 0 }), { user: 'nobody' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(undefined, { user: 'U2' }))).toBe(false);
    ch.tryAnswer('c2c', 'U2', '1');
    await p;
  });

  it('ignores a stale click from a previous question after advancing', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const q1: UserQuestion = { id: 'a', question: '问题1', options: [{ label: 'A1' }, { label: 'B1' }] };
    const q2b: UserQuestion = { id: 'b', question: '问题2', options: [{ label: 'A2' }, { label: 'B2' }] };
    const p = startAsk(ch, 'c2c', 'U1', [q1, q2b]);
    await sleep(20);
    // 答第一题（按钮点击），推进到第二题
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', s: sessionKey('c2c', 'U1'), q: 'a', i: 0 }), { user: 'U1' }))).toBe(true);
    await sleep(20);
    expect(sent).toHaveLength(2); // 第二题已发出
    // 旧题（q=a）按钮在新题发出后被点击 → 忽略，不消费当前题
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', s: sessionKey('c2c', 'U1'), q: 'a', i: 1 }), { user: 'U1' }))).toBe(false);
    // 当前题（q=b）仍可正常作答
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', s: sessionKey('c2c', 'U1'), q: 'b', i: 1 }), { user: 'U1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'a', selected: ['A1'] }, { id: 'b', selected: ['B2'] }] });
  });
});

describe('QuestionChannel: 多会话 routing', () => {
  function recordFor(sessionId: string, peerId: string): QuestionSessionRecordLike {
    return { sessionId, peerId, scope: 'c2c', replyTarget: { scope: 'c2c', targetId: peerId } };
  }

  it('answer(sessionId, text) 不依赖 current', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p = ch.askViaQQ(recordFor('sess-a', 'U1'), { questions: [q2()] });
    await sleep(20);

    expect(ch.answer('sess-a', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('beginAnswerMode：下一条普通文本作为该会话答案，整组结束后退出', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p = ch.askViaQQ(recordFor('sess-a', 'U1'), { questions: [q2()] });
    await sleep(20);

    ch.beginAnswerMode('U1', 'sess-a');
    expect(ch.tryAnswer('c2c', 'U1', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
    // 组已结束：模式自动退出，下一条消息照常走普通流程
    expect(ch.tryAnswer('c2c', 'U1', '随便聊聊')).toBe(false);
  });

  it('按钮 button_data 带 s；非当前会话点击按 s 找回 pending', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p = ch.askViaQQ(recordFor('sess-a', 'U1'), { questions: [q2()] });
    await sleep(20);

    const kb = sent[0]?.opts?.keyboard as { content: { rows: Array<{ buttons: Array<{ action: { data: string } }> }> } };
    const data = JSON.parse(kb.content.rows[1]!.buttons[0]!.action.data) as { s?: string; q: string; i: number };
    expect(data).toMatchObject({ s: 'sess-a', q: 'q', i: 1 });

    const event = {
      id: 'i1',
      type: 1,
      version: 1,
      user_openid: 'U1',
      data: { type: 1, resolved: { button_data: JSON.stringify({ t: 'question', s: 'sess-a', q: 'q', i: 1 }) } },
    } as InteractionEvent;
    expect(ch.handleInteraction(event)).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('点击者不是会话所属用户时忽略', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p = ch.askViaQQ(recordFor('sess-a', 'U1'), { questions: [q2()] });
    await sleep(20);

    const event = {
      id: 'i1',
      type: 1,
      version: 1,
      user_openid: 'U2',
      data: { type: 1, resolved: { button_data: JSON.stringify({ t: 'question', s: 'sess-a', q: 'q', i: 0 }) } },
    } as InteractionEvent;
    expect(ch.handleInteraction(event)).toBe(false);
    expect(ch.answer('sess-a', '1')).toBe(true);
    await p;
  });
});

describe('QuestionChannel.cancelPending', () => {
  it('rejects pending question when the session is evicted', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    ch.cancelPending(sessionKey('c2c', 'U1'));
    await expect(p).rejects.toThrow('cancelled');
  });
});

describe('QuestionChannel.install routing（user-questions/request waterfall）', () => {
  interface Listener {
    handler: (...args: unknown[]) => unknown;
    options?: { global?: boolean; prepend?: boolean };
  }

  function makeEventCtx() {
    const listeners = new Map<string, Listener>();
    const on = vi.fn((event: string, handler: (...args: unknown[]) => unknown, options?: Listener['options']) => {
      listeners.set(event, { handler, options });
      return () => true;
    });
    return { on, listeners };
  }

  function installChannel(ch: QuestionChannel) {
    const ctx = makeEventCtx();
    ch.install(ctx as unknown as Parameters<QuestionChannel['install']>[0]);
    const listener = ctx.listeners.get('user-questions/request');
    if (!listener) throw new Error('waterfall listener not registered');
    return { ctx, handler: listener.handler, options: listener.options };
  }

  it('registers a global, prepended waterfall listener', () => {
    const ch = new QuestionChannel(createManager(), createSender([]), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const { options } = installChannel(ch);
    // 不带 global 会被 agent 作用域过滤；不带 prepend 会输给 Web 端 answerer
    expect(options).toEqual({ global: true, prepend: true });
  });

  it('routes QQ sessions to QQ and delegates others', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord(sessionKey('c2c', 'u9'));
    (record as { sessionId?: string }).sessionId = 'sess-qq';
    const manager = createManager({
      findBySessionId: (id) => (id === 'sess-qq' ? record : undefined),
      getSessionRecord: () => record,
    });
    const ch = new QuestionChannel(manager, createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const { handler } = installChannel(ch);

    const next = vi.fn(async () => ({ answers: [] }));
    await handler({ questions: [q2('x')], agent: { id: 'sess-web' } }, next);
    expect(next).toHaveBeenCalledTimes(1);

    const p = handler({ questions: [q2()], agent: { id: 'sess-qq' } }, next) as Promise<UserQuestionResult>;
    await sleep(10);
    expect(sent).toHaveLength(1);
    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
    expect(next).toHaveBeenCalledTimes(1); // QQ 路径不再委托
  });

  it('投递失败留在待答队列，补发成功后再作答，不退回宿主', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord(sessionKey('c2c', 'u9'));
    (record as { sessionId?: string }).sessionId = 'sess-qq';
    const manager = createManager({
      findBySessionId: (id) => (id === 'sess-qq' ? record : undefined),
      getSessionRecord: () => record,
    });
    const logger = createLogger();
    let down = true;
    const ch = new QuestionChannel(
      manager,
      {
        sendText: vi.fn(async () => {
          if (down) throw new Error('network down');
          return { state: 'delivered' as const };
        }),
        sendCard: vi.fn(async (
          text: string,
          keyboard: Parameters<ChannelSender['sendCard']>[1],
          session?: string,
        ) => {
          if (down) throw new Error('network down');
          sent.push({ text, opts: { keyboard }, session });
          return { state: 'delivered' as const };
        }),
      },
      { askTimeoutMs: 60_000, access: { owner: 'U1' } },
      logger,
    );
    const { handler } = installChannel(ch);

    const next = vi.fn(async () => ({ answers: [{ id: 'q', selected: ['web'] }] }));
    const p = handler({ questions: [q2()], agent: { id: 'sess-qq' } }, next) as Promise<UserQuestionResult>;
    await sleep(10);
    expect(sent).toHaveLength(0);
    expect(next).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();

    down = false;
    await ch.replayUndelivered();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.session).toBe('sess-qq');

    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
    expect(next).not.toHaveBeenCalled();
  });

  it('handoffPending 把挂起的提问交还宿主，不判成中止', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord(sessionKey('c2c', 'u9'));
    (record as { sessionId?: string }).sessionId = 'sess-qq';
    const manager = createManager({
      findBySessionId: (id) => (id === 'sess-qq' ? record : undefined),
      getSessionRecord: () => record,
    });
    const ch = new QuestionChannel(manager, createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    const { handler } = installChannel(ch);

    const next = vi.fn(async () => ({ answers: [{ id: 'q', selected: ['web'] }] }));
    const p = handler({ questions: [q2()], agent: { id: 'sess-qq' } }, next) as Promise<UserQuestionResult>;
    await sleep(10);
    expect(sent).toHaveLength(1);

    ch.handoffPending('sess-qq');

    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['web'] }] });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('下一题投递失败也不结束整组：补发后继续在 QQ 作答', async () => {
    const sent: SentMessage[] = [];
    let down = false;
    const record = makeRecord(sessionKey('c2c', 'u9'));
    (record as { sessionId?: string }).sessionId = 'sess-qq';
    const manager = createManager({
      findBySessionId: (id) => (id === 'sess-qq' ? record : undefined),
      getSessionRecord: () => record,
    });
    const logger = createLogger();
    const ch = new QuestionChannel(
      manager,
      {
        sendText: vi.fn(async () => ({ state: 'delivered' as const })),
        sendCard: vi.fn(async (
          text: string,
          keyboard: Parameters<ChannelSender['sendCard']>[1],
          session?: string,
        ) => {
          if (down) return { state: 'undelivered' as const, reason: 'unavailable' as const };
          sent.push({ text, opts: { keyboard }, session });
          return { state: 'delivered' as const };
        }),
      },
      { askTimeoutMs: 60_000, access: { owner: 'U1' } },
      logger,
    );
    const { handler } = installChannel(ch);

    const next = vi.fn(async () => ({ answers: [
      { id: 'q1', selected: ['web-1'] },
      { id: 'q2', selected: ['web-2'] },
    ] }));
    const p = handler(
      { questions: [q2('q1'), q2('q2')], agent: { id: 'sess-qq' } },
      next,
    ) as Promise<UserQuestionResult>;

    await sleep(10);
    down = true;
    // 首题在 QQ 答完，第二题投递失败 → 整组继续等，不退回宿主
    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true);
    await sleep(10);
    expect(sent).toHaveLength(1);
    expect(next).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();

    down = false;
    await ch.replayUndelivered();
    expect(sent).toHaveLength(2);

    expect(ch.tryAnswer('c2c', 'u9', '2')).toBe(true);
    expect(await p).toEqual({ answers: [
      { id: 'q1', selected: ['A'] },
      { id: 'q2', selected: ['B'] },
    ] });
    expect(next).not.toHaveBeenCalled();
  });

  it('uninstall 只清理 pending，不再改写服务方法', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { askTimeoutMs: 60_000, access: { owner: 'U1' } }, createLogger());
    installChannel(ch);
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(10);
    ch.uninstall();
    await expect(p).rejects.toThrow('unloaded');
  });
});

describe('来源行', () => {
  it('提问与超时提示都带上会话 id，署名统一交给发送端口', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord('session-04de1556-9c1f-4d6a-9b0e-1f2a3b4c5d6e');
    const ch = new QuestionChannel(
      createManager({ findBySessionId: () => record }),
      createSender(sent),
      { askTimeoutMs: 30, access: { owner: 'U1' } },
      createLogger(),
    );

    const p = ch.askViaQQ(record, { questions: [q2()] });
    await expect(p).rejects.toThrow('timed out');
    await sleep(10);

    expect(sent).toHaveLength(2);
    expect(sent[0]!.session).toBe('session-04de1556-9c1f-4d6a-9b0e-1f2a3b4c5d6e');
    expect(sent[1]!.text).toBe('⚠️ 提问已超时，未收到回答。');
    expect(sent[1]!.session).toBe('session-04de1556-9c1f-4d6a-9b0e-1f2a3b4c5d6e');
  });
});
