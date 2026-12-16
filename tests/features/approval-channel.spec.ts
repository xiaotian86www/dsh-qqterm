import { describe, it, expect, vi } from 'vitest';
import {
  ApprovalChannel,
  type ApprovalOutcome,
  type ApprovalRequest,
} from '../../src/features/approval-channel.ts';
import { buildApprovalText } from '../../src/features/approval-renderer.ts';
import type { Logger } from '../../src/types.ts';
import type { SessionManager, SessionRecord } from '../../src/features/session/index.ts';
import type { Outbound } from '../../src/transport/send.ts';
import type { AskDelivery } from '../../src/platform/ask.ts';
import { createTestAsk, testLogger } from './test-ask.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface SentMessage {
  text: string;
  opts?: { keyboard?: unknown };
}

/** 发送端口的最小替身：卡片落地成正文与键盘，结局一律「已送达」 */
function createSender(sent: SentMessage[]): Pick<Outbound, 'card'> {
  return {
    card: vi.fn(async (markdown: string, keyboard?: unknown) => {
      sent.push({
        text: markdown,
        ...(keyboard === undefined ? {} : { opts: { keyboard } }),
      });
      return undefined;
    }),
  };
}

function makeRecord(key: string): SessionRecord {
  return { sessionId: key } as unknown as SessionRecord;
}

function qqManager() {
  return {
    findBySessionId: (id: string) => (id === 'sess-qq' ? makeRecord('sess-qq') : undefined),
  };
}

type TestApprovalRequest = Omit<ApprovalRequest, 'next'>;

function commandOf(events: readonly unknown[] | undefined, callId: string | undefined): string | undefined {
  if (callId === undefined) return undefined;
  for (let i = (events?.length ?? 0) - 1; i >= 0; i -= 1) {
    const event = events![i] as { type?: string; data?: { callId?: unknown; arguments?: unknown } };
    if (event.type !== 'tool/call' || String(event.data?.callId) !== callId) continue;
    const raw = event.data?.arguments;
    if (typeof raw !== 'string') return undefined;
    try {
      const parsed = JSON.parse(raw) as { command?: unknown };
      if (typeof parsed.command === 'string') return parsed.command;
    } catch { /* fall through */ }
    return raw;
  }
  return undefined;
}

function makeRequest(opts?: {
  id?: string;
  toolName?: string;
  callId?: string;
  reason?: string;
  events?: readonly unknown[];
  signal?: AbortSignal;
  /** 模拟拿不到 live session 的审批上下文（跨进程/投影后的 Agent）。 */
  noSession?: boolean;
}): TestApprovalRequest {
  const command = opts?.noSession === true ? undefined : commandOf(opts?.events, opts?.callId);
  return {
    sessionId: opts?.id ?? 'sess-qq',
    toolName: opts?.toolName ?? 'bash',
    ...(opts?.callId !== undefined ? { callId: opts.callId } : {}),
    ...(command === undefined ? {} : { command }),
    ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
  };
}

/** 从已发送卡片的 keyboard 提取指定决策的 button_data（含 Ask 注入的 a） */
function extractButtonData(msg: SentMessage, d: 'allow' | 'deny'): string {
  const kb = msg.opts?.keyboard as { content: { rows: Array<{ buttons: Array<{ action: { data: string } }> }> } };
  const index = d === 'allow' ? 0 : 1;
  const button = kb.content.rows.flatMap((row) => row.buttons)[index];
  if (!button) throw new Error(`button ${d} not found`);
  return button.action.data;
}

function buttonDataOf(sent: SentMessage[], d: 'allow' | 'deny'): string {
  return extractButtonData(sent[sent.length - 1]!, d);
}

/** 挂到宿主端口并模拟适配层：不认领时委托 next */
function installAndCapture(ch: ApprovalChannel): {
  handler: (req: TestApprovalRequest, next: () => Promise<ApprovalOutcome>) => unknown;
} {
  let neutral: ((request: ApprovalRequest) => Promise<ApprovalOutcome | undefined> | undefined) | undefined;
  ch.install({ onApprovalRequest: (handler) => { neutral = handler; } });
  const handler = (req: TestApprovalRequest, next: () => Promise<ApprovalOutcome>): unknown => {
    const result = neutral!({ ...req, next });
    return result === undefined ? next() : result;
  };
  return { handler };
}

interface Harness {
  ch: ApprovalChannel;
  ask: AskDelivery;
  handler: (req: TestApprovalRequest, next: () => Promise<ApprovalOutcome>) => unknown;
}

function setup(opts?: {
  sent?: SentMessage[];
  manager?: { findBySessionId: (id: string) => SessionRecord | undefined };
  owner?: string;
  logger?: Logger;
  sender?: Pick<Outbound, 'card'>;
}): Harness {
  const sent = opts?.sent ?? [];
  const logger = opts?.logger ?? createLogger();
  const ask = createTestAsk(opts?.sender ?? createSender(sent), { owner: opts?.owner ?? 'peer-qq', logger });
  const ch = new ApprovalChannel((opts?.manager ?? qqManager()) as unknown as SessionManager, ask, logger, (_sessionId, markdown) => markdown);
  const captured = installAndCapture(ch);
  return { ch, ask, ...captured };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('buildApprovalText', () => {
  it('renders tool name, gated command and reason', () => {
    const req = makeRequest({ toolName: 'bash', reason: '用户要求列出文件' });
    const text = buildApprovalText(req, 'ls -la');
    expect(text).toContain('bash');
    expect(text).toContain('ls -la');
    expect(text).toContain('用户要求列出文件');
  });

  it('当前会话没有来源行：标题直接在首行，前面不多出空行', () => {
    const text = buildApprovalText(makeRequest({ toolName: 'bash' }), 'ls');
    expect(text.startsWith('**🔐 执行审批**\n\n🔧 工具: bash')).toBe(true);
  });

  it('不带来源行：正文直接从标题开始', () => {
    const text = buildApprovalText(makeRequest({ toolName: 'bash' }), 'ls');
    expect(text.startsWith('> `#')).toBe(false);
  });
});

describe('ApprovalChannel.install', () => {
  it('routes QQ sessions to park and delegates others to next', async () => {
    const sent: SentMessage[] = [];
    const { ch, ask, handler } = setup({ sent });

    const delegated = await handler(makeRequest({ id: 'sess-web' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    expect(delegated).toBe('unavailable');
    expect(sent).toHaveLength(0);

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.opts?.keyboard).toBeDefined();

    expect(ask.handleButton(buttonDataOf(sent, 'allow'), 'peer-qq')).toBe(true);
    await expect(p).resolves.toBe('allowed-once');
  });

  it('handoffPending 把挂起的审批交还宿主 answerer', async () => {
    const sent: SentMessage[] = [];
    const { ch, handler } = setup({ sent });

    const next = vi.fn(async () => 'allowed-once' as ApprovalOutcome);
    const p = handler(makeRequest({ id: 'sess-qq' }), next) as Promise<ApprovalOutcome>;
    await sleep(20);
    expect(sent).toHaveLength(1);

    await ch.handoffPending('sess-qq');

    await expect(p).resolves.toBe('allowed-once');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('recovers the gated command from the session log', async () => {
    const sent: SentMessage[] = [];
    const { ch, handler } = setup({ sent });

    const events = [{ type: 'tool/call', data: { callId: 'c1', arguments: JSON.stringify({ command: 'ls -la' }) } }];
    const p = handler(makeRequest({ id: 'sess-qq', callId: 'c1', events }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent[0]!.text).toContain('ls -la');

    ch.cancelPending('sess-qq');
    await expect(p).resolves.toBe('cancelled');
  });

  it('通道只挂到宿主端口，不直接订阅宿主事件', () => {
    const { handler } = setup({ manager: { findBySessionId: () => undefined } });
    expect(handler).toBeTypeOf('function');
  });

  it('旧卡片（请求 id 不匹配）点击不 settle，仅当前请求的 id 生效', async () => {
    const sent: SentMessage[] = [];
    const { ch, ask, handler } = setup({ sent });

    const first = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    ch.cancelPending('sess-qq');
    await expect(first).resolves.toBe('cancelled');

    const second = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent).toHaveLength(2);

    const staleData = extractButtonData(sent[0]!, 'allow');
    expect(ask.handleButton(staleData, 'peer-qq')).toBe(false);

    expect(ask.handleButton(buttonDataOf(sent, 'allow'), 'peer-qq')).toBe(true);
    await expect(second).resolves.toBe('allowed-once');
  });

  it('点击者身份缺失（无 openid）拒绝（fail-closed）', async () => {
    const sent: SentMessage[] = [];
    const { ch, ask, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    expect(ask.handleButton(buttonDataOf(sent, 'allow'), undefined)).toBe(false);

    ch.cancelPending('sess-qq');
    await expect(p).resolves.toBe('cancelled');
  });

  it('私聊卡片转发给他人点击无效', async () => {
    const sent: SentMessage[] = [];
    const { ch, ask, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    expect(ask.handleButton(buttonDataOf(sent, 'allow'), 'forwarded-user')).toBe(false);

    ch.cancelPending('sess-qq');
    await expect(p).resolves.toBe('cancelled');
  });

  it('still sends the prompt when the session log is unavailable', async () => {
    const sent: SentMessage[] = [];
    const { ch, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq', noSession: true }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('bash');

    ch.cancelPending('sess-qq');
    await expect(p).resolves.toBe('cancelled');
  });
});

describe('ApprovalChannel.cancelPending', () => {
  it('settles deny as rejected and ignores unknown buttons', async () => {
    const sent: SentMessage[] = [];
    const { ask, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    expect(ask.handleButton(JSON.stringify({ a: 'nope', i: 0 }), 'peer-qq')).toBe(false);
    expect(ask.handleButton(buttonDataOf(sent, 'deny'), 'peer-qq')).toBe(true);
    await expect(p).resolves.toBe('rejected');
  });

  it('cancels a pending approval on session eviction', async () => {
    const sent: SentMessage[] = [];
    const { ch, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    ch.cancelPending('sess-qq');
    await expect(p).resolves.toBe('cancelled');
  });

  it('QQ 投递进了队列也保持审批挂起，不退回宿主', async () => {
    const sent: SentMessage[] = [];
    const logger = createLogger();
    const { ch, handler } = setup({
      sent,
      logger,
      sender: {
        card: vi.fn(async () => undefined),
      },
    });

    const delegated = vi.fn(async () => 'allowed-once' as ApprovalOutcome);
    const p = handler(makeRequest({ id: 'sess-qq' }), delegated);
    await sleep(20);
    expect(sent).toHaveLength(0);
    expect(delegated).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();

    ch.cancelPending('sess-qq');
    await expect(p).resolves.toBe('cancelled');
    expect(delegated).not.toHaveBeenCalled();
  });
});
