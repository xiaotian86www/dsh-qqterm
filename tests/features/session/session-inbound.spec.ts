/**
 * 会话层入站：建会话、创建期告警只发一次、把 sessionId 交给功能层。
 */
import { describe, expect, it, vi } from 'vitest';
import { createSessionInbound } from '../../../src/features/session/inbound.ts';
import { WorktreeError } from '../../../src/features/session/worktree.ts';
import type { SessionManager, SessionOpenResult, SessionRecord } from '../../../src/features/session/index.ts';
import type { InboundMessage } from '../../../src/features/ports.ts';
import type { SlashCommand } from '../../../src/features/commands/types.ts';
import type { Logger } from '../../../src/types.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function recordOf(sessionId = 'session-a'): SessionRecord {
  return { sessionId } as SessionRecord;
}

type CreationFacts = Partial<Pick<SessionOpenResult, 'worktreeReceipt' | 'teamError' | 'settingWarning'>>;

function managerOf(record: SessionRecord, facts: CreationFacts = {}): SessionManager {
  let first = true;
  return {
    getOrCreateResult: vi.fn(async () => {
      const opened = first ? { ...facts, record } : { record };
      first = false;
      return opened;
    }),
    findBySessionId: vi.fn((sessionId: string) => sessionId === record.sessionId ? record : undefined),
    submitPrompt: vi.fn(async (target: SessionRecord, text: string) => {
      target.lastPrompt = text;
      return { messageId: 'm1', placement: 'started' as const };
    }),
    isCurrentSession: vi.fn(() => true),
    sessionTitle: vi.fn(() => undefined),
    canMutateQueue: vi.fn(() => false),
    tryAnswer: vi.fn(() => false),
  } as unknown as SessionManager;
}

function failingManager(error: unknown): SessionManager {
  return {
    getOrCreateResult: vi.fn(async () => { throw error; }),
    submitPrompt: vi.fn(),
    tryAnswer: vi.fn(() => false),
  } as unknown as SessionManager;
}

function portOf(
  manager: SessionManager,
  sendText: ReturnType<typeof vi.fn>,
  commands: readonly SlashCommand[] = [],
) {
  return { port: createSessionInbound({ manager, logger, sendText, commands, maxQueue: 20 }) };
}

function messageOf(text = 'hi'): InboundMessage {
  return { text, attachments: [] };
}

const sendTextOf = (): ReturnType<typeof vi.fn> => vi.fn(async (_body: string) => {});

function sentTexts(sendText: ReturnType<typeof vi.fn>): string[] {
  return sendText.mock.calls.map(call => String(call[0]));
}

describe('会话层入站：创建与告警', () => {
  it('建树失败：说清会话没创建，重发会重新尝试', async () => {
    const sendText = sendTextOf();
    const manager = failingManager(new WorktreeError('create', 'fatal: cannot lock ref'));
    const { port } = portOf(manager, sendText);

    await port.message(messageOf());

    expect(sentTexts(sendText).at(-1)).toBe('❌ 没能建工作树: fatal: cannot lock ref');
    expect(logger.error).toHaveBeenCalledWith('ERROR creating session: fatal: cannot lock ref');
    expect(manager.submitPrompt).not.toHaveBeenCalled();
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
    const manager = managerOf(record, { worktreeReceipt: { baseCommit: '6b1f02c0ffee', parent: 'main' } });
    const first = sendTextOf();
    const { port } = portOf(manager, first);

    await port.message(messageOf('一'));

    expect(sentTexts(first)).toContain('✅ 已开启新会话（从 `main` 拉出新工作树）');

    const second = sendTextOf();
    await portOf(manager, second).port.message(messageOf('二'));
    expect(sentTexts(second)).toHaveLength(0);
  });

  it('团队模式没开成：补一句，也只发一次', async () => {
    const record = recordOf();
    const manager = managerOf(record, { teamError: 'agentTeams 未启用' });
    const first = sendTextOf();
    const { port } = portOf(manager, first);

    await port.message(messageOf('一'));

    expect(sentTexts(first)).toContain('⚠️ 团队模式没开: agentTeams 未启用');

    const second = sendTextOf();
    await portOf(manager, second).port.message(messageOf('二'));
    expect(sentTexts(second)).toHaveLength(0);
  });
});

describe('会话层入站：帧路由', () => {
  it('建好会话后把消息连同会话交给入站处理', async () => {
    const record = recordOf('session-x');
    const manager = managerOf(record);
    const { port } = portOf(manager, sendTextOf());

    await port.message(messageOf('你好'));

    expect(manager.submitPrompt).toHaveBeenCalledWith(record, '你好');
  });

  it('没有内容的消息不建会话', async () => {
    const manager = managerOf(recordOf());
    const { port } = portOf(manager, sendTextOf());

    await port.message({ text: '   ', attachments: [] });

    expect(manager.getOrCreateResult).not.toHaveBeenCalled();
    expect(manager.submitPrompt).not.toHaveBeenCalled();
  });

  it('文本回答从统一消息入口进入问答通道，不建会话', async () => {
    const manager = {
      ...managerOf(recordOf()),
      tryAnswer: vi.fn(() => true),
    } as unknown as SessionManager;
    const { port } = portOf(manager, sendTextOf());

    await port.message({ text: ' 1 ', attachments: [] });

    expect(manager.tryAnswer).toHaveBeenCalledWith('1');
    expect(manager.getOrCreateResult).not.toHaveBeenCalled();
  });

  it('处理中的普通消息按 merge 合并成下一条，顺序不变', async () => {
    const record = recordOf('session-q');
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const manager = {
      ...managerOf(record),
      getOrCreateResult: vi.fn(async () => {
        start();
        await gate;
        return { record };
      }),
    } as unknown as SessionManager;
    const { port } = portOf(manager, sendTextOf());

    const first = port.message(messageOf('一'));
    await started;
    const second = port.message(messageOf('二'));
    const third = port.message(messageOf('三'));
    await Promise.all([second, third]);
    release();
    await first;

    expect(vi.mocked(manager.submitPrompt).mock.calls.map((call) => call[1])).toEqual(['一', '二\n三']);
  });
});