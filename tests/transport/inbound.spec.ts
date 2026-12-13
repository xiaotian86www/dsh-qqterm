/**
 * 入站端口：消息必须立刻交给目标会话，不能挂在「本轮结束」上
 *
 * 回归点：处理函数等 `whenIdle()` 会让 concurrencyGuard（以 QQ 用户为键）一直
 * 占着锁，正在生成的会话因此挡住另一个空闲会话，用户看到的是「发给空闲会话的
 * prompt 在排队」。会话内的先后由宿主 next-turn inbox 保证，这里只验证派发。
 */
import { describe, expect, it, vi } from 'vitest';
import { createChatPort } from '../../src/features/inbound.ts';
import { WorktreeError } from '../../src/session/worktree.ts';
import { createQQUserMessage } from '../../src/session/user-message.ts';
import type { SessionManager, SessionRecord } from '../../src/session/index.ts';
import type { InboundMessage } from '../../src/ports.ts';
import type { Logger } from '../../src/types.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const ASK = { handleButton: () => false } as never;

function messageOf(text = 'hi', quote?: InboundMessage['quote']): InboundMessage {
  return { senderId: 'u1', text, attachments: [], ...(quote ? { quote } : {}) };
}

/** 走一遍入站端口：功能层只认 InboundMessage */
async function deliver(
  manager: SessionManager,
  sendText: (body: string) => Promise<void>,
  text = 'hi',
  quote?: InboundMessage['quote'],
): Promise<void> {
  const port = createChatPort({ manager, logger, sendText, ask: ASK });
  await port.message(messageOf(text, quote));
}

/**
 * 造一条「生成中」的会话记录。
 * `whenIdle` 永远不 resolve：实现若在这里等待，测试会超时失败。
 */
function makeRecord(sessionId: string, status: 'idle' | 'running' = 'running'): {
  record: SessionRecord;
  followup: ReturnType<typeof vi.fn>;
  whenIdle: ReturnType<typeof vi.fn>;
} {
  const followup = vi.fn();
  const whenIdle = vi.fn(() => new Promise<void>(() => {}));
  const agent = {
    id: sessionId,
    ctx: {} as never,
    status,
    session: { id: sessionId, snapshotEvents: () => [] },
    cancel: vi.fn(),
    followup,
    steer: vi.fn(),
    inbox: { nextTurn: [], nextStep: [] },
    whenIdle,
  };
  const record: SessionRecord = {
    sessionKey: 'qqterm:app:chat',
    sessionId,
    agent: agent as unknown as SessionRecord['agent'],
    replyTarget: { scope: 'c2c', targetId: 'u1', msgId: 'm1' },
    scope: 'c2c',
    peerId: 'u1',
    senderId: 'u1',
  };
  return { record, followup, whenIdle };
}

function managerOf(
  records: SessionRecord[],
  placement: 'started' | 'queued' = 'started',
  canMutateQueue = false,
): SessionManager {
  let index = 0;
  return {
    getOrCreate: vi.fn(async () => records[Math.min(index++, records.length - 1)]),
    // 入站只消费 submitPrompt 的结果，落点判定在 manager 单测里覆盖
    submitPrompt: vi.fn((record: SessionRecord, text: string) => {
      record.lastPrompt = text;
      const message = createQQUserMessage(text);
      record.agent.followup(message);
      return { messageId: message.id, placement };
    }),
    isCurrentSession: vi.fn(() => true),
    canMutateQueue: vi.fn(() => canMutateQueue),
  } as unknown as SessionManager;
}

/** followup 收到的 UserMessage 正文 */
function textOf(message: unknown): string {
  const content = (message as { content?: Array<{ text?: string }> }).content ?? [];
  return content.map(block => block.text ?? '').join('');
}

const sendTextOf = (): ReturnType<typeof vi.fn> => vi.fn(async (_body: string) => {});

/** 提示文本发送的调用参数 */
function sentTexts(sendText: ReturnType<typeof vi.fn>): string[] {
  return sendText.mock.calls.map((call) => String(call[0]));
}

describe('入站端口：派发不等待本轮 turn', () => {
  it('会话生成中也立即返回，不等 whenIdle', async () => {
    const { record, followup, whenIdle } = makeRecord('session-a');
    const manager = managerOf([record]);

    await deliver(manager, sendTextOf(), '继续');

    expect(followup).toHaveBeenCalledTimes(1);
    expect(textOf(followup.mock.calls[0]?.[0])).toBe('继续');
    expect(whenIdle).not.toHaveBeenCalled();
  });

  it('排队回执不挡返回：消息已交给宿主，回执带插话链接', async () => {
    const { record } = makeRecord('session-a');
    const manager = managerOf([record], 'queued', true);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const sendText = vi.fn(() => pending);

    const returned = await Promise.race([
      deliver(manager, sendText as never, '继续').then(() => true),
      new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 100); }),
    ]);
    expect(returned).toBe(true);
    expect(record.agent.followup).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledTimes(1);
    const body = String(sendText.mock.calls[0]?.[0]);
    expect(body).toContain('✅ 正在排队');
    expect(body).toContain('/steer #');
    expect(body).toContain('插话');
    release();
    await pending;
  });

  it('核心设为插话：回执说已插话，并仍立即返回', async () => {
    const { record } = makeRecord('session-a');
    const manager = managerOf([record], 'steered', false);
    const sendText = vi.fn(async (_body: string) => {});

    await deliver(manager, sendText, '继续');

    expect(record.agent.followup).toHaveBeenCalledTimes(1);
    expect(sendText.mock.calls[0]?.[0]).toBe('✅ 已插话');
  });

  it('空闲会话的消息马上进 followup，不被另一个生成中的会话挡住', async () => {
    const busy = makeRecord('session-busy');
    const idle = makeRecord('session-idle', 'idle');
    const manager = managerOf([busy.record, idle.record]);

    // 第一条把「当前会话」推进生成中；第二条目标已是空闲会话
    await deliver(manager, sendTextOf(), '第一条');
    await deliver(manager, sendTextOf(), '第二条');

    expect(busy.followup).toHaveBeenCalledTimes(1);
    expect(idle.followup).toHaveBeenCalledTimes(1);
    expect(textOf(idle.followup.mock.calls[0]?.[0])).toBe('第二条');
  });

  it('同一会话连发两条：两条都交给宿主排队，按顺序', async () => {
    const { record, followup } = makeRecord('session-a');
    const manager = managerOf([record]);

    await deliver(manager, sendTextOf(), '一');
    await deliver(manager, sendTextOf(), '二');

    expect(followup).toHaveBeenCalledTimes(2);
    expect(followup.mock.calls.map(call => textOf(call[0]))).toEqual(['一', '二']);
  });
});

describe('入站端口：工作树', () => {
  function failingManager(error: unknown): SessionManager {
    return { getOrCreate: vi.fn(async () => { throw error; }) } as unknown as SessionManager;
  }

  it('建树失败：说清会话没创建，重发会重新尝试', async () => {
    const sendText = sendTextOf();

    await deliver(failingManager(new WorktreeError('create', 'fatal: cannot lock ref')), sendText, 'hi');

    expect(sentTexts(sendText).at(-1)).toBe('❌ 没能建工作树: fatal: cannot lock ref');
    expect(logger.error).toHaveBeenCalledWith('ERROR creating session: fatal: cannot lock ref');
  });

  it('建树失败且读到了父分支：点明从哪个分支拉', async () => {
    const sendText = sendTextOf();

    await deliver(failingManager(new WorktreeError('create', 'fatal: bad revision', undefined, 'main')), sendText, 'hi');

    expect(sentTexts(sendText).at(-1)).toBe('❌ 没能从 `main` 建工作树: fatal: bad revision');
  });

  it('读不到基点提交：会话没创建，不降级到主检出', async () => {
    const sendText = sendTextOf();

    await deliver(failingManager(new WorktreeError('base', '没能读到当前分支的提交')), sendText, 'hi');

    expect(sentTexts(sendText).at(-1)).toBe('❌ 没能读到当前分支的提交');
  });

  it('工作树重建失败：只说原因，不谎称会话没了', async () => {
    const sendText = sendTextOf();
    await deliver(failingManager(new WorktreeError('restore', 'fatal: path exists')), sendText, 'hi');

    expect(sentTexts(sendText).at(-1)).toBe('❌ 工作树重建失败: fatal: path exists');
  });

  it('非工作树错误仍然走通用兜底', async () => {
    const sendText = sendTextOf();

    await deliver(failingManager(new Error('EIO')), sendText, 'hi');

    expect(sentTexts(sendText).at(-1)).toBe('⚠️ 处理消息时出现异常');
  });

  it('新会话建了树：回执只发一次，之后不再重复', async () => {
    const { record } = makeRecord('session-a');
    record.worktreeReceipt = { baseCommit: '6b1f02c0ffee', parent: 'main' };
    const manager = managerOf([record]);
    const first = sendTextOf();

    await deliver(manager, first, '一');

    expect(sentTexts(first)).toContain('✅ 已开启新会话（从 `main` 拉出新工作树）');
    expect(record.worktreeReceipt).toBeUndefined();

    const second = sendTextOf();
    await deliver(manager, second, '二');
    expect(sentTexts(second)).toHaveLength(0);
  });

  it('团队模式没开成：补一句，也只发一次', async () => {
    const { record } = makeRecord('session-a');
    record.teamError = 'agentTeams 未启用';
    const manager = managerOf([record]);
    const first = sendTextOf();

    await deliver(manager, first, '一');

    expect(sentTexts(first)).toContain('⚠️ 团队模式没开: agentTeams 未启用');
    expect(record.teamError).toBeUndefined();

    const second = sendTextOf();
    await deliver(manager, second, '二');
    expect(sentTexts(second)).toHaveLength(0);
  });
});

describe('入站端口：引用消息', () => {
  it('引用块在前、当前正文在后，只投递一条消息', async () => {
    const { record, followup } = makeRecord('session-a');
    const manager = managerOf([record]);

    await deliver(manager, sendTextOf(), '新文本', { text: '旧文本', truncated: false, attachments: [] });

    expect(followup).toHaveBeenCalledTimes(1);
    expect(textOf(followup.mock.calls[0]?.[0])).toBe(
      '[Quoted message begins]\n旧文本\n[Quoted message ends]\n[Current message]\n新文本',
    );
  });

  it('只有引用没有正文也照常投递：整条消息就是引用块', async () => {
    const { record, followup } = makeRecord('session-a');
    const manager = managerOf([record]);

    await deliver(manager, sendTextOf(), '', { text: '旧文本', truncated: false, attachments: [] });

    expect(followup).toHaveBeenCalledTimes(1);
    expect(textOf(followup.mock.calls[0]?.[0])).toBe(
      '[Quoted message begins]\n旧文本\n[Quoted message ends]',
    );
  });

  it('引用附件段排在引用块前面', async () => {
    const { record, followup } = makeRecord('session-a');
    const manager = managerOf([record]);

    await deliver(manager, sendTextOf(), '新文本', {
      text: '旧文本',
      truncated: false,
      attachments: [{ kind: 'image', filename: 'pic.jpg', url: 'https://x/y.jpg', localPath: '/tmp/pic.jpg' }],
    });

    expect(textOf(followup.mock.calls[0]?.[0])).toBe(
      '[Reference attachments]\n  - Image: /tmp/pic.jpg\n\n'
      + '[Quoted message begins]\n旧文本\n[Quoted message ends]\n[Current message]\n新文本',
    );
  });

  it('引用取不到又没有正文：整条丢弃，不投递空消息', async () => {
    const { record, followup } = makeRecord('session-a');
    const manager = managerOf([record]);

    await deliver(manager, sendTextOf(), '', { text: '', truncated: false, attachments: [] });

    expect(followup).not.toHaveBeenCalled();
  });
});
