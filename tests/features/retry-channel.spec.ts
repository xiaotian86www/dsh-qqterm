/**
 * 轮次失败后的「重发 / 放弃」卡片。
 *
 * 回归点：失败告知不直出宿主原始 code + JSON，并且必须给恢复入口；
 * 可重试失败挂两个按钮，配置类失败只讲原因。
 */
import { describe, it, expect, vi } from 'vitest';
import { decorateSessionMessage } from '../../src/features/session-source.ts';
import { RetryChannel, type RetryResend } from '../../src/features/retry-channel.ts';
import type { SessionRecord } from '../../src/features/session/index.ts';
import type { Logger } from '../../src/types.ts';
import type { Outbound } from '../../src/transport/send.ts';

type ChannelSender = Pick<Outbound, 'text' | 'card'>;
import type { AskDelivery } from '../../src/transport/ask.ts';
import { createTestAsk } from './test-ask.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface SentMessage {
  text: string;
  opts?: { keyboard?: unknown };
}

function createSender(
  sent: SentMessage[],
  opts?: { failKeyboard?: boolean; queued?: boolean },
): ChannelSender {
  return {
    card: vi.fn(async (markdown: string, keyboard: unknown) => {
      if (opts?.queued) return undefined;
      if (opts?.failKeyboard) return 'blocked';
      sent.push({ text: markdown, opts: { keyboard } });
      return undefined;
    }),
    text: vi.fn(async (markdown: string) => {
      sent.push({ text: markdown });
      return undefined;
    }),
  };
}

const failure = { code: 'RATE_LIMIT', message: '429: {"type":"server_error"}' };
const PROMPT = '上一条原始消息';

function makeRecord(opts?: {
  sessionId?: string;
  lastPrompt?: string | null;
}): SessionRecord {
  const sessionId = opts?.sessionId ?? 'qqterm:app:chat';
  const lastPrompt = opts?.lastPrompt === undefined ? PROMPT : opts.lastPrompt;
  return {
    sessionId,
    replyTarget: { scope: 'c2c', targetId: 'x' },
    ...(lastPrompt === null ? {} : { lastPrompt }),
  } as unknown as SessionRecord;
}

function createChannel(
  sent: SentMessage[],
  opts?: { current?: boolean; title?: string; enabled?: boolean; failKeyboard?: boolean; queued?: boolean },
) {
  const logger = createLogger();
  const sender = createSender(sent, {
    failKeyboard: opts?.failKeyboard,
    queued: opts?.queued,
  });
  const present = (sessionId: string, markdown: string, withFooter = true): string => (
    opts?.current === false
      ? decorateSessionMessage(markdown, sessionId, opts.title, false, false, withFooter)
      : markdown
  );
  const ask = createTestAsk(sender, { owner: 'U1', logger });
  const resend = vi.fn<RetryResend>(async (sessionId: string) => ({
    ok: true,
    sessionId,
    messageId: 'm1',
    placement: 'started',
  }));
  const channel = new RetryChannel(
    { ask: (request) => ask.ask(request), text: (markdown, ttlMs) => sender.text(markdown, ttlMs) },
    { retryOffer: { enabled: opts?.enabled ?? true } },
    logger,
    resend,
    present,
  );
  return { channel, ask, sender, logger, resend };
}

/** 取最后一张卡片上指定动作的 button_data（Ask 已注入 a） */
function buttonDataOf(sent: SentMessage[], d: 'resend' | 'discard'): string {
  const kb = sent[sent.length - 1]?.opts?.keyboard as { content: { rows: Array<{ buttons: Array<{ action: { data: string } }> }> } };
  const index = d === 'resend' ? 0 : 1;
  const button = kb.content.rows.flatMap((row) => row.buttons)[index];
  if (!button) throw new Error(`button ${d} not found`);
  return button.action.data;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('RetryChannel.offer', () => {
  it('可重试失败挂两个按钮，正文含真实重试次数与原因', async () => {
    const sent: SentMessage[] = [];
    const { channel } = createChannel(sent);
    expect(await channel.offer(makeRecord().sessionId, PROMPT, failure, 5)).toBe(true);

    const text = sent[0]?.text ?? '';
    expect(text).toContain('⚠️ 上游服务异常，重试 5 次未成功');
    expect(text).toContain('原因: `RATE_LIMIT` · 429');
    expect(text).toContain('> 👇 点「重发」重跑上一条消息');
    expect(sent[0]?.opts?.keyboard).toBeDefined();
  });

  it('没有原文时不挂卡片（也没法重发）', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ lastPrompt: null });
    const { channel } = createChannel(sent);
    expect(await channel.offer(record.sessionId, record.lastPrompt, failure, 5)).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('配置关闭时交给调用方发普通失败文案', async () => {
    const sent: SentMessage[] = [];
    const { channel } = createChannel(sent, { enabled: false });
    expect(await channel.offer(makeRecord().sessionId, PROMPT, failure, 5)).toBe(false);
    expect(channel.enabled).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('键盘送不到就是没送到：不挂卡片，改发普通失败文案', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord();
    const { channel, resend } = createChannel(sent, { failKeyboard: true });
    expect(await channel.offer(record.sessionId, record.lastPrompt, failure, 2)).toBe(true);
    await sleep(10);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('❌ 本轮失败');
    expect(resend).not.toHaveBeenCalled();
  });

  it('卡片还在队列里时也算交给队列：按钮到达后仍能点', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask, resend } = createChannel(sent, { queued: true });
    expect(await channel.offer(record.sessionId, record.lastPrompt, failure, 1)).toBe(true);
    expect(sent).toHaveLength(0);

    expect(ask.handleButton(JSON.stringify({ a: 'stale', i: 0 }), 'U1')).toBe(false);
    expect(resend).not.toHaveBeenCalled();
  });

  it('非当前会话的卡片带来源行', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel } = createChannel(sent, { current: false, title: '修登录' });
    await channel.offer(record.sessionId, record.lastPrompt, failure, 1);
    expect(sent[0]?.text.startsWith('> `s:')).toBe(true);
    expect(sent[0]?.text).toContain('修登录');
  });
});

describe('RetryChannel 按钮（经 Ask）', () => {
  it('点「重发」重发上一条原文', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask, resend } = createChannel(sent);
    await channel.offer(record.sessionId, record.lastPrompt, failure, 1);

    expect(ask.handleButton(buttonDataOf(sent, 'resend'), 'U1')).toBe(true);
    await sleep(10);
    expect(resend).toHaveBeenCalledTimes(1);
    expect(resend.mock.calls[0]?.[0]).toBe(record.sessionId);
    expect(resend.mock.calls[0]?.[1]).toBe(PROMPT);
    await sleep(10);
    expect(sent.at(-1)?.text).toContain('✅ 已重发上一条消息');
  });

  it('点「放弃」只回执，不重发', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask, resend } = createChannel(sent);
    await channel.offer(record.sessionId, record.lastPrompt, failure, 1);

    expect(ask.handleButton(buttonDataOf(sent, 'discard'), 'U1')).toBe(true);
    expect(resend).not.toHaveBeenCalled();
    await sleep(10);
    expect(sent.at(-1)?.text).toContain('✅ 已放弃重发');
  });

  it('同一张卡只能点一次', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask, resend } = createChannel(sent);
    await channel.offer(record.sessionId, record.lastPrompt, failure, 1);

    const data = buttonDataOf(sent, 'resend');
    expect(ask.handleButton(data, 'U1')).toBe(true);
    expect(ask.handleButton(data, 'U1')).toBe(false);
    await sleep(10);
    expect(resend).toHaveBeenCalledTimes(1);
  });

  it('别人点不动这张卡', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask, resend } = createChannel(sent);
    await channel.offer(record.sessionId, record.lastPrompt, failure, 1);

    expect(ask.handleButton(buttonDataOf(sent, 'resend'), 'U2')).toBe(false);
    expect(resend).not.toHaveBeenCalled();
  });

  it('非重发按钮 / 缺请求 id 一律忽略', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask, resend } = createChannel(sent);
    await channel.offer(record.sessionId, record.lastPrompt, failure, 1);

    expect(ask.handleButton(JSON.stringify({ t: 'approval', d: 'deny' }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ a: 'stale', i: 0 }), 'U1')).toBe(false);
    expect(ask.handleButton('not-json', 'U1')).toBe(false);
    expect(resend).not.toHaveBeenCalled();
  });

  it('卡片不过期：没有定时器，过一会儿点仍然重发', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask, resend } = createChannel(sent);
    await channel.offer(record.sessionId, record.lastPrompt, failure, 1);

    await sleep(30);
    expect(ask.handleButton(buttonDataOf(sent, 'resend'), 'U1')).toBe(true);
    await sleep(10);
    expect(resend).toHaveBeenCalledTimes(1);
  });

  it('uninstall 清掉所有待确认状态', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask } = createChannel(sent);
    await channel.offer(record.sessionId, record.lastPrompt, failure, 1);

    channel.uninstall();
    expect(ask.handleButton(buttonDataOf(sent, 'resend'), 'U1')).toBe(false);
  });
});
