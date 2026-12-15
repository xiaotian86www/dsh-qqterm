/**
 * 会话层入站：建会话、创建期告警只发一次、把 sessionId 交给功能层。
 */
import { describe, expect, it, vi } from 'vitest';
import { createSessionInbound } from '../../../src/features/session/inbound.ts';
import { WorktreeError } from '../../../src/features/session/worktree.ts';
import type { SessionManager, SessionRecord } from '../../../src/features/session/index.ts';
import type { ChatPort, InboundMessage } from '../../../src/features/ports.ts';
import type { Logger } from '../../../src/types.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function recordOf(sessionId = 'session-a'): SessionRecord {
  return { sessionId, scope: 'c2c', peerId: 'u1', senderId: 'u1' } as SessionRecord;
}

function managerOf(record: SessionRecord): SessionManager {
  return { getOrCreate: vi.fn(async () => record) } as unknown as SessionManager;
}

function failingManager(error: unknown): SessionManager {
  return { getOrCreate: vi.fn(async () => { throw error; }) } as unknown as SessionManager;
}

function chatOf(): ChatPort & { message: ReturnType<typeof vi.fn> } {
  return { message: vi.fn(async () => {}) } as unknown as ChatPort & { message: ReturnType<typeof vi.fn> };
}

const askOf = () => ({ handleButton: vi.fn(() => false) as never, answerText: vi.fn() as never });

function portOf(
  manager: SessionManager,
  sendText: ReturnType<typeof vi.fn>,
  chat = chatOf(),
  ask = askOf(),
) {
  return {
    port: createSessionInbound({ manager, logger, sendText, ask: ask as never, chat }),
    chat,
    ask,
  };
}

function messageOf(text = 'hi'): InboundMessage {
  return { senderId: 'u1', text, attachments: [] };
}

const sendTextOf = (): ReturnType<typeof vi.fn> => vi.fn(async (_body: string) => {});

function sentTexts(sendText: ReturnType<typeof vi.fn>): string[] {
  return sendText.mock.calls.map(call => String(call[0]));
}

describe('会话层入站：创建与告警', () => {
  it('建树失败：说清会话没创建，重发会重新尝试', async () => {
    const sendText = sendTextOf();
    const { port, chat } = portOf(failingManager(new WorktreeError('create', 'fatal: cannot lock ref')), sendText);

    await port.message(messageOf());

    expect(sentTexts(sendText).at(-1)).toBe('❌ 没能建工作树: fatal: cannot lock ref');
    expect(logger.error).toHaveBeenCalledWith('ERROR creating session: fatal: cannot lock ref');
    expect(chat.message).not.toHaveBeenCalled();
  });

  it('建树失败且读到了父分支：点明从哪个分支拉', async () => {
    const sendText = sendTextOf();
    const { port } = portOf(failingManager(new WorktreeError('create', 'fatal: bad revision', undefined, 'main')), sendText);

    await port.message(messageOf());

    expect(sentTexts(sendText).at(-1)).toBe('❌ 没能从 `main` 建工作树: fatal: bad revision');
  });

  it('读不到基点提交：会话没创建，不降级到主检出', async () => {
    const sendText = sendTextOf();
    const { port } = portOf(failingManager(new WorktreeError('base', '没能读到当前分支的提交')), sendText);

    await port.message(messageOf());

    expect(sentTexts(sendText).at(-1)).toBe('❌ 没能读到当前分支的提交');
  });

  it('工作树重建失败：只说原因，不谎称会话没了', async () => {
    const sendText = sendTextOf();
    const { port } = portOf(failingManager(new WorktreeError('restore', 'fatal: path exists')), sendText);

    await port.message(messageOf());

    expect(sentTexts(sendText).at(-1)).toBe('❌ 工作树重建失败: fatal: path exists');
  });

  it('非工作树错误仍然走通用兜底', async () => {
    const sendText = sendTextOf();
    const { port } = portOf(failingManager(new Error('EIO')), sendText);

    await port.message(messageOf());

    expect(sentTexts(sendText).at(-1)).toBe('⚠️ 处理消息时出现异常');
  });

  it('新会话建了树：回执只发一次，之后不再重复', async () => {
    const record = recordOf();
    record.worktreeReceipt = { baseCommit: '6b1f02c0ffee', parent: 'main' };
    const manager = managerOf(record);
    const first = sendTextOf();
    const { port } = portOf(manager, first);

    await port.message(messageOf('一'));

    expect(sentTexts(first)).toContain('✅ 已开启新会话（从 `main` 拉出新工作树）');
    expect(record.worktreeReceipt).toBeUndefined();

    const second = sendTextOf();
    await portOf(manager, second).port.message(messageOf('二'));
    expect(sentTexts(second)).toHaveLength(0);
  });

  it('团队模式没开成：补一句，也只发一次', async () => {
    const record = recordOf();
    record.teamError = 'agentTeams 未启用';
    const manager = managerOf(record);
    const first = sendTextOf();
    const { port } = portOf(manager, first);

    await port.message(messageOf('一'));

    expect(sentTexts(first)).toContain('⚠️ 团队模式没开: agentTeams 未启用');
    expect(record.teamError).toBeUndefined();

    const second = sendTextOf();
    await portOf(manager, second).port.message(messageOf('二'));
    expect(sentTexts(second)).toHaveLength(0);
  });
});

describe('会话层入站：帧路由', () => {
  it('建好会话后把 sessionId 一并交给功能层', async () => {
    const { port, chat } = portOf(managerOf(recordOf('session-x')), sendTextOf());

    await port.message(messageOf('你好'));

    expect(chat.message).toHaveBeenCalledWith({ text: '你好', attachments: [], sessionId: 'session-x' });
  });

  it('没有内容的消息不建会话', async () => {
    const manager = managerOf(recordOf());
    const { port, chat } = portOf(manager, sendTextOf());

    await port.message({ senderId: 'u1', text: '   ', attachments: [] });

    expect(manager.getOrCreate).not.toHaveBeenCalled();
    expect(chat.message).not.toHaveBeenCalled();
  });

  it('文本回答委托当前会话的问答通道', () => {
    const manager = {
      questionChannel: { tryAnswer: vi.fn(() => true) },
    } as unknown as SessionManager;
    const { port } = portOf(manager, sendTextOf());

    expect(port.answer('u1', ' 1 ')).toBe(true);
    expect(manager.questionChannel!.tryAnswer).toHaveBeenCalledWith('c2c', 'u1', '1');
  });

  it('按钮点击委托问答通道', () => {
    const { port, ask } = portOf(managerOf(recordOf()), sendTextOf());

    port.click({ data: 'x', clicker: 'u1' });

    expect(ask.handleButton).toHaveBeenCalledWith('x', 'u1');
  });
});