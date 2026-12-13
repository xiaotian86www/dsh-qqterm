import { describe, it, expect, vi } from 'vitest';
import type { EventOptions } from '@deepseek-ai/cordis';
import {
  ApprovalChannel,
  type ApprovalOutcome,
  type ApprovalRequest,
  type ApprovalSessionRecordLike,
  type ApprovalChannelContext,
} from '../../src/features/approval-channel.ts';
import { buildApprovalKeyboard, buildApprovalText } from '../../src/features/approval-renderer.ts';
import type { ChatScope, Logger } from '../../src/types.ts';
import type { ChannelSender } from '../../src/transport/send.ts';
import type { Ask } from '../../src/transport/ask.ts';
import { createTestAsk, testLogger } from './test-ask.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface SentMessage {
  text: string;
  opts?: { keyboard?: unknown };
}

/** 发送端口的最小替身：拆出正文与键盘，结局一律「已送达」 */
function createSender(sent: SentMessage[]): ChannelSender {
  return {
    text: vi.fn(async (_sessionId: string | undefined, markdown: string, keyboard?: unknown) => {
      sent.push({
        text: markdown,
        ...(keyboard === undefined ? {} : { opts: { keyboard } }),
      });
      return { accepted: true as const, sent: true as const };
    }),
    file: vi.fn(async () => ({ accepted: true as const, sent: true as const })),
  };
}

const sessionKey = (scope: ChatScope, peerId: string): string => `qqterm:app:${scope}:${peerId}`;

function makeRecord(key: string): ApprovalSessionRecordLike {
  return { sessionId: key };
}

function qqManager() {
  return {
    findBySessionId: (id: string) => (id === 'sess-qq' ? makeRecord(sessionKey('c2c', 'peer-qq')) : undefined),
  };
}

function makeRequest(opts?: {
  id?: string;
  toolName?: string;
  callId?: string;
  reason?: string;
  events?: ReturnType<NonNullable<ApprovalRequest['agent']['session']>['snapshotEvents']>;
  signal?: AbortSignal;
  /** 模拟拿不到 live session 的审批上下文（跨进程/投影后的 Agent）。 */
  noSession?: boolean;
}): ApprovalRequest {
  return {
    agent: opts?.noSession === true
      ? { id: opts?.id ?? 'sess-qq' }
      : { id: opts?.id ?? 'sess-qq', session: { snapshotEvents: () => opts?.events ?? [] } },
    toolName: opts?.toolName ?? 'bash',
    ...(opts?.callId !== undefined ? { callId: opts.callId } : {}),
    ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
  };
}

/** 从已发送卡片的 keyboard 提取指定决策的 button_data（含 Ask 注入的 a） */
function extractButtonData(msg: SentMessage, d: 'allow' | 'deny'): string {
  const kb = msg.opts?.keyboard as { content: { rows: Array<{ buttons: Array<{ action: { data: string } }> }> } };
  const button = kb.content.rows[0]!.buttons.find((b) => (JSON.parse(b.action.data) as { d: string }).d === d);
  if (!button) throw new Error(`button ${d} not found`);
  return button.action.data;
}

function buttonDataOf(sent: SentMessage[], d: 'allow' | 'deny'): string {
  return extractButtonData(sent[sent.length - 1]!, d);
}

/** 注册 approval/request 监听并捕获 handler，供测试手动触发 */
function installAndCapture(ch: ApprovalChannel): {
  handler: (req: unknown, next: unknown) => unknown;
  options?: EventOptions;
} {
  const captured: {
    handler?: (req: unknown, next: unknown) => unknown;
    options?: EventOptions;
  } = {};
  const ctx: ApprovalChannelContext = {
    on: vi.fn((event: string, handler: (req: unknown, next: unknown) => unknown, options?: EventOptions) => {
      if (event === 'approval/request') {
        captured.handler = handler;
        captured.options = options;
      }
      return () => true;
    }),
  };
  ch.install(ctx);
  return { handler: captured.handler!, ...(captured.options !== undefined ? { options: captured.options } : {}) };
}

interface Harness {
  ch: ApprovalChannel;
  ask: Ask;
  handler: (req: unknown, next: unknown) => unknown;
  options?: EventOptions;
}

function setup(opts?: {
  sent?: SentMessage[];
  manager?: { findBySessionId: (id: string) => ApprovalSessionRecordLike | undefined };
  owner?: string;
  logger?: Logger;
  sender?: ChannelSender;
}): Harness {
  const sent = opts?.sent ?? [];
  const logger = opts?.logger ?? createLogger();
  const ask = createTestAsk(opts?.sender ?? createSender(sent), { owner: opts?.owner ?? 'peer-qq', logger });
  const ch = new ApprovalChannel(opts?.manager ?? qqManager(), ask, logger);
  const captured = installAndCapture(ch);
  return { ch, ask, ...captured };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('buildApprovalKeyboard', () => {
  it('builds two mutually-exclusive buttons with type-tagged data', () => {
    const kb = buildApprovalKeyboard();
    const buttons = kb.content.rows[0]?.buttons ?? [];
    expect(buttons).toHaveLength(2);

    const allow = buttons[0]!;
    expect(allow.action.type).toBe(1);
    expect(allow.action.click_limit).toBe(1);
    expect(JSON.parse(allow.action.data)).toEqual({ t: 'approval', d: 'allow' });

    const deny = buttons[1]!;
    expect(JSON.parse(deny.action.data)).toEqual({ t: 'approval', d: 'deny' });
  });
});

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

    await ch.handoffPending(sessionKey('c2c', 'peer-qq'));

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

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });

  it('registers a global waterfall listener without probing the approval service', () => {
    const { handler, options } = setup({ manager: { findBySessionId: () => undefined } });
    expect(handler).toBeTypeOf('function');
    expect(options).toEqual({ global: true, prepend: true });
  });

  it('旧卡片（请求 id 不匹配）点击不 settle，仅当前请求的 id 生效', async () => {
    const sent: SentMessage[] = [];
    const { ch, ask, handler } = setup({ sent });

    const first = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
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

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });

  it('私聊卡片转发给他人点击无效', async () => {
    const sent: SentMessage[] = [];
    const { ch, ask, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    expect(ask.handleButton(buttonDataOf(sent, 'allow'), 'forwarded-user')).toBe(false);

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });

  it('still sends the prompt when the session log is unavailable', async () => {
    const sent: SentMessage[] = [];
    const { ch, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq', noSession: true }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('bash');

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });
});

describe('ApprovalChannel.cancelPending', () => {
  it('settles deny as rejected and ignores unknown buttons', async () => {
    const sent: SentMessage[] = [];
    const { ask, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    expect(ask.handleButton(JSON.stringify({ t: 'question', i: 0 }), 'peer-qq')).toBe(false);
    expect(ask.handleButton(buttonDataOf(sent, 'deny'), 'peer-qq')).toBe(true);
    await expect(p).resolves.toBe('rejected');
  });

  it('cancels a pending approval on session eviction', async () => {
    const sent: SentMessage[] = [];
    const { ch, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });

  it('QQ 投递进了队列也保持审批挂起，不退回宿主', async () => {
    const sent: SentMessage[] = [];
    const logger = createLogger();
    const { ch, handler } = setup({
      sent,
      logger,
      sender: {
        text: vi.fn(async () => ({ accepted: true as const, sent: false as const })),
        file: vi.fn(async () => ({ accepted: true as const, sent: true as const })),
      },
    });

    const delegated = vi.fn(async () => 'allowed-once' as ApprovalOutcome);
    const p = handler(makeRequest({ id: 'sess-qq' }), delegated);
    await sleep(20);
    expect(sent).toHaveLength(0);
    expect(delegated).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
    expect(delegated).not.toHaveBeenCalled();
  });
});
