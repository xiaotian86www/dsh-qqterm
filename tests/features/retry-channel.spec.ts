/**
 * 轮次失败后的「重发 / 放弃」卡片。
 *
 * 回归点：失败告知不直出宿主原始 code + JSON，并且必须给恢复入口；
 * 可重试失败挂两个按钮，配置类失败只讲原因。
 */
import { describe, it, expect, vi } from 'vitest';
import { decorateSessionMessage } from '../../src/transport/session-source.ts';
import { RetryChannel, type RetrySessionRecordLike } from '../../src/features/retry-channel.ts';
import type { ChatScope, Logger } from '../../src/types.ts';
import type { ChannelSender, Content, Origin } from '../../src/transport/send.ts';
import type { Ask } from '../../src/transport/ask.ts';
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
  opts?: { failKeyboard?: boolean; failAll?: boolean; queued?: boolean; current?: boolean; title?: string },
): ChannelSender {
  const decorate = (body: string, sessionId: string | undefined, withFooter: boolean): string => (
    sessionId !== undefined && opts?.current === false
      ? decorateSessionMessage(body, sessionId, opts.title, false, false, withFooter)
      : body
  );
  const send = vi.fn(async (origin: Origin | undefined, content: Content) => {
    const session = origin?.key;
    if (opts?.failAll) return { accepted: false as const, reason: 'transient' as const };
    if (content.kind === 'card') {
      if (opts?.queued) return { accepted: true as const, sent: false as const };
      if (opts?.failKeyboard) return { accepted: false as const, reason: 'blocked' as const };
      sent.push({ text: decorate(content.markdown, session, false), opts: { keyboard: content.keyboard } });
      return { accepted: true as const, sent: true as const };
    }
    sent.push({ text: decorate(content.kind === 'media' ? content.name : content.markdown, session, true) });
    return { accepted: true as const, sent: true as const };
  });
  return { send };
}

const failure = { code: 'RATE_LIMIT', message: '429: {"type":"server_error"}' };
const PROMPT = '上一条原始消息';

function makeRecord(opts?: {
  sessionId?: string;
  peerId?: string | null;
  lastPrompt?: string | null;
}): RetrySessionRecordLike & { agent: { followup: ReturnType<typeof vi.fn> } } {
  const scope: ChatScope = 'c2c';
  const sessionId = opts?.sessionId ?? 'qqterm:app:chat';
  const record: RetrySessionRecordLike & { agent: { followup: ReturnType<typeof vi.fn> } } = {
    sessionId,
    scope,
    replyTarget: { scope, targetId: 'x' },
    agent: { followup: vi.fn() },
  };
  const peerId = opts?.peerId === undefined ? 'U1' : opts.peerId;
  if (peerId !== null) record.peerId = peerId;
  const lastPrompt = opts?.lastPrompt === undefined ? PROMPT : opts.lastPrompt;
  if (lastPrompt !== null) record.lastPrompt = lastPrompt;
  return record;
}

function createChannel(
  sent: SentMessage[],
  opts?: { current?: boolean; title?: string; enabled?: boolean; failKeyboard?: boolean; failAll?: boolean; queued?: boolean },
): { channel: RetryChannel; ask: Ask; sender: ChannelSender; logger: Logger } {
  const logger = createLogger();
  const sender = createSender(sent, {
    failKeyboard: opts?.failKeyboard,
    failAll: opts?.failAll,
    queued: opts?.queued,
    current: opts?.current,
    title: opts?.title,
  });
  const ask = createTestAsk(sender, { owner: 'U1', logger });
  const channel = new RetryChannel(ask, sender, { retryOffer: { enabled: opts?.enabled ?? true } }, logger);
  return { channel, ask, sender, logger };
}

/** 取最后一张卡片上指定动作的 button_data（Ask 已注入 a） */
function buttonDataOf(sent: SentMessage[], d: 'resend' | 'discard'): string {
  const kb = sent[sent.length - 1]?.opts?.keyboard as { content: { rows: Array<{ buttons: Array<{ action: { data: string } }> }> } };
  for (const row of kb.content.rows) {
    for (const button of row.buttons) {
      const data = JSON.parse(button.action.data) as { d?: string };
      if (data.d === d) return button.action.data;
    }
  }
  throw new Error(`button ${d} not found`);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('RetryChannel.offer', () => {
  it('可重试失败挂两个按钮，正文含真实重试次数与原因', async () => {
    const sent: SentMessage[] = [];
    const { channel } = createChannel(sent);
    expect(await channel.offer(makeRecord(), failure, 5)).toBe(true);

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
    expect(await channel.offer(record, failure, 5)).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('配置关闭时交给调用方发普通失败文案', async () => {
    const sent: SentMessage[] = [];
    const { channel } = createChannel(sent, { enabled: false });
    expect(await channel.offer(makeRecord(), failure, 5)).toBe(false);
    expect(channel.enabled).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('键盘送不到就是没送到：不挂卡片，也不改发纯文本', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord();
    const { channel, ask } = createChannel(sent, { failKeyboard: true });
    expect(await channel.offer(record, failure, 2)).toBe(false);
    expect(sent).toHaveLength(0);
    expect(record.agent.followup).not.toHaveBeenCalled();
    expect(ask.handleButton(JSON.stringify({ t: 'retry', d: 'resend' }), 'U1')).toBe(false);
  });

  it('卡片还在队列里时也算交给队列：按钮到达后仍能点', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask } = createChannel(sent, { queued: true });
    expect(await channel.offer(record, failure, 1)).toBe(true);
    expect(sent).toHaveLength(0);

    expect(ask.handleButton(JSON.stringify({ t: 'retry', d: 'resend' }), 'U1')).toBe(false);
    expect(record.agent.followup).not.toHaveBeenCalled();
  });

  it('两条通道都发不出去时返回 false，让调用方兜底', async () => {
    const sent: SentMessage[] = [];
    const { channel } = createChannel(sent, { failAll: true });
    expect(await channel.offer(makeRecord(), failure, 1)).toBe(false);
  });

  it('非当前会话的卡片带来源行', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel } = createChannel(sent, { current: false, title: '修登录' });
    await channel.offer(record, failure, 1);
    expect(sent[0]?.text.startsWith('> `#')).toBe(true);
    expect(sent[0]?.text).toContain('修登录');
  });
});

describe('RetryChannel 按钮（经 Ask）', () => {
  it('点「重发」重发上一条原文', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask } = createChannel(sent);
    await channel.offer(record, failure, 1);

    expect(ask.handleButton(buttonDataOf(sent, 'resend'), 'U1')).toBe(true);
    await sleep(10);
    expect(record.agent.followup).toHaveBeenCalledTimes(1);
    const message = record.agent.followup.mock.calls[0]?.[0] as { content?: Array<{ text?: string }> };
    expect(message.content?.[0]?.text).toBe(PROMPT);
    await sleep(10);
    expect(sent.at(-1)?.text).toContain('✅ 已重发上一条消息');
  });

  it('点「放弃」只回执，不重发', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask } = createChannel(sent);
    await channel.offer(record, failure, 1);

    expect(ask.handleButton(buttonDataOf(sent, 'discard'), 'U1')).toBe(true);
    expect(record.agent.followup).not.toHaveBeenCalled();
    await sleep(10);
    expect(sent.at(-1)?.text).toContain('✅ 已放弃重发');
  });

  it('同一张卡只能点一次', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask } = createChannel(sent);
    await channel.offer(record, failure, 1);

    const data = buttonDataOf(sent, 'resend');
    expect(ask.handleButton(data, 'U1')).toBe(true);
    expect(ask.handleButton(data, 'U1')).toBe(false);
    await sleep(10);
    expect(record.agent.followup).toHaveBeenCalledTimes(1);
  });

  it('别人点不动这张卡', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a', peerId: 'U1' });
    const { channel, ask } = createChannel(sent);
    await channel.offer(record, failure, 1);

    expect(ask.handleButton(buttonDataOf(sent, 'resend'), 'U2')).toBe(false);
    expect(record.agent.followup).not.toHaveBeenCalled();
  });

  it('会话记录缺 peerId 时也按 owner 拒绝别人', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a', peerId: null });
    const { channel, ask } = createChannel(sent);
    await channel.offer(record, failure, 1);

    expect(ask.handleButton(buttonDataOf(sent, 'resend'), 'U2')).toBe(false);
    expect(record.agent.followup).not.toHaveBeenCalled();
  });

  it('非重发按钮 / 缺请求 id 一律忽略', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask } = createChannel(sent);
    await channel.offer(record, failure, 1);

    expect(ask.handleButton(JSON.stringify({ t: 'approval', d: 'deny' }), 'U1')).toBe(false);
    expect(ask.handleButton(JSON.stringify({ t: 'retry', d: 'resend' }), 'U1')).toBe(false);
    expect(ask.handleButton('not-json', 'U1')).toBe(false);
    expect(record.agent.followup).not.toHaveBeenCalled();
  });

  it('卡片不过期：没有定时器，过一会儿点仍然重发', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask } = createChannel(sent);
    await channel.offer(record, failure, 1);

    await sleep(30);
    expect(ask.handleButton(buttonDataOf(sent, 'resend'), 'U1')).toBe(true);
    await sleep(10);
    expect(record.agent.followup).toHaveBeenCalledTimes(1);
  });

  it('uninstall 清掉所有待确认状态', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord({ sessionId: 'sess-a' });
    const { channel, ask } = createChannel(sent);
    await channel.offer(record, failure, 1);

    channel.uninstall();
    expect(ask.handleButton(buttonDataOf(sent, 'resend'), 'U1')).toBe(false);
  });
});
