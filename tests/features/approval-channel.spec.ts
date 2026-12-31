import { describe, it, expect, vi } from 'vitest';
import {
  ApprovalChannel,
  type ApprovalOutcome,
  type ApprovalRequest,
} from '../../src/features/approval-channel.ts';
import { buildApprovalText } from '../../src/features/approval-renderer.ts';
import type { Logger } from '../../src/types.ts';
import type { Outbound } from '../../src/transport/send.ts';
import type { AskDelivery } from '../../src/transport/ask.ts';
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

function makeRequest(opts?: {
  id?: string;
  toolName?: string;
  callId?: string;
  command?: string;
  reason?: string;
  signal?: AbortSignal;
}): ApprovalRequest {
  return {
    sessionId: opts?.id ?? 'sess-qq',
    toolName: opts?.toolName ?? 'bash',
    ...(opts?.callId !== undefined ? { callId: opts.callId } : {}),
    ...(opts?.command !== undefined ? { command: opts.command } : {}),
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

interface Harness {
  ch: ApprovalChannel;
  ask: AskDelivery;
  handler: (req: unknown, next: unknown) => unknown;
}

function setup(opts?: {
  sent?: SentMessage[];
  owner?: string;
  logger?: Logger;
  sender?: Pick<Outbound, 'card'>;
}): Harness {
  const sent = opts?.sent ?? [];
  const logger = opts?.logger ?? createLogger();
  const ask = createTestAsk(opts?.sender ?? createSender(sent), { owner: opts?.owner ?? 'peer-qq', logger });
  const ch = new ApprovalChannel(ask, logger, (_sessionId, markdown) => markdown);
  return { ch, ask, handler: (req, next) => ch.handleRequest(req as ApprovalRequest, next as () => Promise<ApprovalOutcome>) };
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
    expect(text.startsWith('> `s:')).toBe(false);
  });
});

describe('ApprovalChannel.handleRequest', () => {
  it('带 sessionId 的审批走 QQ，缺 sessionId 交还 waterfall 链', async () => {
    const sent: SentMessage[] = [];
    const { ask, handler } = setup({ sent });

    const delegated = await handler({ toolName: 'bash' } as ApprovalRequest, () => Promise.resolve('unavailable' as ApprovalOutcome));
    expect(delegated).toBe('unavailable');
    expect(sent).toHaveLength(0);

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.opts?.keyboard).toBeDefined();

    expect(ask.handleButton(buttonDataOf(sent, 'allow'), 'peer-qq')).toBe(true);
    await expect(p).resolves.toBe('allowed-once');
  });

  it('同一会话新审批到达时作废旧挂起项', async () => {
    const sent: SentMessage[] = [];
    const { ask, handler } = setup({ sent });

    const first = handler(makeRequest({ id: 'sess-qq', callId: 'c1' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    const second = handler(makeRequest({ id: 'sess-qq', callId: 'c2' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await expect(first).resolves.toBe('cancelled');
    await sleep(20);

    expect(ask.handleButton(buttonDataOf(sent, 'allow'), 'peer-qq')).toBe(true);
    await expect(second).resolves.toBe('allowed-once');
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

  it('renders the normalized command text', async () => {
    const sent: SentMessage[] = [];
    const { ch, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq', callId: 'c1', command: 'ls -la' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent[0]!.text).toContain('ls -la');

    ch.cancelPending('sess-qq');
    await expect(p).resolves.toBe('cancelled');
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

  it('replayPending 沿用原问题与按钮重发，旧卡片仍可作答', async () => {
    const sent: SentMessage[] = [];
    const { ch, ask, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    const oldAllow = buttonDataOf(sent, 'allow');

    expect(await ch.replayPending('sess-qq')).toBe(true);
    await sleep(20);
    expect(sent).toHaveLength(2);
    expect(buttonDataOf(sent, 'allow')).toBe(oldAllow);
    expect(ask.handleButton(oldAllow, 'peer-qq')).toBe(true);
    await expect(p).resolves.toBe('allowed-once');
  });

  it('没有挂起审批时 replayPending 返回 false', async () => {
    const { ch } = setup();

    expect(await ch.replayPending('sess-qq')).toBe(false);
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

  it('still sends the prompt when the command is unavailable', async () => {
    const sent: SentMessage[] = [];
    const { ch, handler } = setup({ sent });

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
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
