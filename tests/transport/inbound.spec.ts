/**
 * 入站处理器：消息必须立刻交给目标会话，不能挂在「本轮结束」上
 *
 * 回归点：处理函数等 `whenIdle()` 会让 concurrencyGuard（以 QQ 用户为键）一直
 * 占着锁，正在生成的会话因此挡住另一个空闲会话，用户看到的是「发给空闲会话的
 * prompt 在排队」。会话内的先后由宿主 next-turn inbox 保证，这里只验证派发。
 */
import { describe, expect, it, vi } from 'vitest';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { handleInbound } from '../../src/transport/inbound.ts';
import { WorktreeError } from '../../src/session/worktree.ts';
import { createQQUserMessage } from '../../src/session/user-message.ts';
import type { SessionManager, SessionRecord } from '../../src/session/index.ts';
import type { Logger, ReplyTarget } from '../../src/types.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function makeCtx(content = 'hi', messageId = 'm1'): MiddlewareContext {
  return {
    bot: { sendMarkdown: vi.fn(async () => ({ id: 'm2' })) },
    message: { content, senderId: 'u1', kind: 'c2c', messageId },
    replyTarget: { scope: 'c2c', targetId: 'u1', msgId: messageId },
    state: {},
    log: logger,
    stop: vi.fn(),
    receivedAt: Date.now(),
  } as unknown as MiddlewareContext;
}

/** 提示文本发送：用例仍按 bot.sendMarkdown 的调用断言 */
function sendTextOf(ctx: MiddlewareContext): (target: ReplyTarget, body: string) => Promise<void> {
  return async (target, body) => {
    await ctx.bot.sendMarkdown(target as never, body);
  };
}

/**
 * 造一条「生成中」的会话记录。
 * `whenIdle` 永远不 resolve：旧实现会在这里挂住，测试因此超时失败。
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

describe('handleInbound：派发不等待本轮 turn', () => {
  it('会话生成中也立即返回，不等 whenIdle', async () => {
    const { record, followup, whenIdle } = makeRecord('session-a');
    const manager = managerOf([record]);
    const ctx = makeCtx('继续');

    await handleInbound(ctx, manager, logger, sendTextOf(ctx));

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
    const ctx = makeCtx('继续');

    const returned = await Promise.race([
      handleInbound(ctx, manager, logger, sendText as never).then(() => true),
      new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 100); }),
    ]);
    expect(returned).toBe(true);
    expect(record.agent.followup).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledTimes(1);
    const body = String(sendText.mock.calls[0]?.[1]);
    expect(body).toContain('✅ 正在排队');
    expect(body).toContain('/steer #');
    expect(body).toContain('插话');
    release();
    await pending;
  });

  it('核心设为插话：回执说已插话，并仍立即返回', async () => {
    const { record } = makeRecord('session-a');
    const manager = managerOf([record], 'steered', false);
    const sendText = vi.fn(async () => {});

    await handleInbound(makeCtx('继续'), manager, logger, sendText as never);

    expect(record.agent.followup).toHaveBeenCalledTimes(1);
    const body = String(sendText.mock.calls[0]?.[1]);
    expect(body).toBe('✅ 已插话');
  });

  it('空闲会话的消息马上进 followup，不被另一个生成中的会话挡住', async () => {
    const busy = makeRecord('session-busy');
    const idle = makeRecord('session-idle', 'idle');
    const manager = managerOf([busy.record, idle.record]);

    // 第一条把「当前会话」推进生成中；第二条目标已是空闲会话
    const first = makeCtx('第一条');
    await handleInbound(first, manager, logger, sendTextOf(first));
    const second = makeCtx('第二条');
    await handleInbound(second, manager, logger, sendTextOf(second));

    expect(busy.followup).toHaveBeenCalledTimes(1);
    expect(idle.followup).toHaveBeenCalledTimes(1);
    expect(textOf(idle.followup.mock.calls[0]?.[0])).toBe('第二条');
  });

  it('同一会话连发两条：两条都交给宿主排队，按顺序', async () => {
    const { record, followup } = makeRecord('session-a');
    const manager = managerOf([record]);

    const first = makeCtx('一');
    await handleInbound(first, manager, logger, sendTextOf(first));
    const second = makeCtx('二');
    await handleInbound(second, manager, logger, sendTextOf(second));

    expect(followup).toHaveBeenCalledTimes(2);
    expect(followup.mock.calls.map(call => textOf(call[0]))).toEqual(['一', '二']);
  });
});

describe('handleInbound：工作树', () => {
  /** 取出 bot.sendMarkdown 的调用参数 */
  function sent(ctx: ReturnType<typeof makeCtx>): Array<[unknown, string]> {
    return (ctx.bot.sendMarkdown as unknown as { mock: { calls: Array<[unknown, string]> } }).mock.calls;
  }

  function failingManager(error: unknown): SessionManager {
    return { getOrCreate: vi.fn(async () => { throw error; }) } as unknown as SessionManager;
  }

  it('建树失败：说清会话没创建，重发会重新尝试', async () => {
    const ctx = makeCtx('hi');

    await handleInbound(
      ctx,
      failingManager(new WorktreeError('create', 'fatal: cannot lock ref')),
      logger,
      sendTextOf(ctx),
    );

    expect(sent(ctx).at(-1)?.[1]).toBe(
      '❌ 没能建工作树: fatal: cannot lock ref\n本次会话没有创建，重发一次可重试，或再发一条 /new 就地开始。',
    );
  });

  it('建树失败且读到了父分支：点明从哪个分支拉', async () => {
    const ctx = makeCtx('hi');

    await handleInbound(
      ctx,
      failingManager(new WorktreeError('create', 'fatal: bad revision', undefined, 'main')),
      logger,
      sendTextOf(ctx),
    );

    expect(sent(ctx).at(-1)?.[1]).toBe(
      '❌ 没能从 `main` 建工作树: fatal: bad revision\n本次会话没有创建，重发一次可重试，或再发一条 /new 就地开始。',
    );
  });

  it('读不到基点提交：会话没创建，不降级到主检出', async () => {
    const ctx = makeCtx('hi');

    await handleInbound(
      ctx,
      failingManager(new WorktreeError('base', '没能读到当前分支的提交')),
      logger,
      sendTextOf(ctx),
    );

    expect(sent(ctx).at(-1)?.[1]).toBe(
      '❌ 没能读到当前分支的提交\n本次会话没有创建，重发一次可重试，或再发一条 /new 就地开始。',
    );
  });

  it('工作树重建失败：给下一步，不谎称会话没了', async () => {
    const ctx = makeCtx('hi');
    await handleInbound(
      ctx,
      failingManager(new WorktreeError('restore', 'fatal: path exists')),
      logger,
      sendTextOf(ctx),
    );

    expect(sent(ctx).at(-1)?.[1]).toBe(
      '❌ 工作树重建失败: fatal: path exists · 用 /new 重新开会话',
    );
  });

  it('非工作树错误仍然走通用兜底', async () => {
    const ctx = makeCtx('hi');

    await handleInbound(ctx, failingManager(new Error('EIO')), logger, sendTextOf(ctx));

    expect(sent(ctx).at(-1)?.[1]).toBe('⚠️ 处理消息时出现异常');
  });

  it('新会话建了树：回执只发一次，之后不再重复', async () => {
    const { record } = makeRecord('session-a');
    record.worktreeNotice = '✅ 已在新工作树 `dsh-x` 里开启会话\n从 `main` 拉出 · 路径: `D:\\repo\\.agents\\worktrees\\dsh-x`';
    const manager = managerOf([record]);
    const first = makeCtx('一');

    await handleInbound(first, manager, logger, sendTextOf(first));

    expect(sent(first).some(([, text]) => text === '✅ 已在新工作树 `dsh-x` 里开启会话\n从 `main` 拉出 · 路径: `D:\\repo\\.agents\\worktrees\\dsh-x`')).toBe(true);
    expect(record.worktreeNotice).toBeUndefined();

    const second = makeCtx('二');
    await handleInbound(second, manager, logger, sendTextOf(second));
    expect(sent(second)).toHaveLength(0);
  });

  it('团队模式没开成：补一句，也只发一次', async () => {
    const { record } = makeRecord('session-a');
    record.teamError = 'agentTeams 未启用';
    const manager = managerOf([record]);
    const first = makeCtx('一');

    await handleInbound(first, manager, logger, sendTextOf(first));

    expect(sent(first).some(([, text]) => text === '⚠️ 团队模式没开: agentTeams 未启用')).toBe(true);
    expect(record.teamError).toBeUndefined();

    const second = makeCtx('二');
    await handleInbound(second, manager, logger, sendTextOf(second));
    expect(sent(second)).toHaveLength(0);
  });
});

describe('handleInbound：引用消息', () => {
  it('引用块在前、当前正文在后，只投递一条消息', async () => {
    const { record, followup } = makeRecord('session-a');
    const manager = managerOf([record]);
    const ctx = makeCtx('新文本');
    ctx.state.quote = { source: 'msg_elements', text: '旧文本' } as never;

    await handleInbound(ctx, manager, logger, sendTextOf(ctx));

    expect(followup).toHaveBeenCalledTimes(1);
    expect(textOf(followup.mock.calls[0]?.[0])).toBe(
      '[Quoted message begins]\n旧文本\n[Quoted message ends]\n[Current message]\n新文本',
    );
  });

  it('只有引用没有正文也照常投递：整条消息就是引用块', async () => {
    const { record, followup } = makeRecord('session-a');
    const manager = managerOf([record]);
    const ctx = makeCtx('');
    ctx.state.quote = { source: 'msg_elements', text: '旧文本' } as never;

    await handleInbound(ctx, manager, logger, sendTextOf(ctx));

    expect(followup).toHaveBeenCalledTimes(1);
    expect(textOf(followup.mock.calls[0]?.[0])).toBe(
      '[Quoted message begins]\n旧文本\n[Quoted message ends]',
    );
  });

  it('引用附件段排在引用块前面', async () => {
    const { record, followup } = makeRecord('session-a');
    const manager = managerOf([record]);
    const ctx = makeCtx('新文本');
    ctx.state.quote = {
      source: 'msg_elements',
      text: '旧文本',
      attachments: [{ contentType: 'image/jpeg', filename: 'pic.jpg', url: 'https://x/y.jpg' }],
    } as never;
    ctx.state.downloadedQuoteFiles = [
      { filename: 'pic.jpg', contentType: 'image', localPath: '/tmp/pic.jpg' },
    ] as never;

    await handleInbound(ctx, manager, logger, sendTextOf(ctx));

    expect(textOf(followup.mock.calls[0]?.[0])).toBe(
      '[Reference attachments]\n  - Image: /tmp/pic.jpg\n\n'
      + '[Quoted message begins]\n旧文本\n[Quoted message ends]\n[Current message]\n新文本',
    );
  });

  it('引用取不到又没有正文：整条丢弃，不投递空消息', async () => {
    const { record, followup } = makeRecord('session-a');
    const manager = managerOf([record]);
    const ctx = makeCtx('');
    ctx.state.quote = { source: 'none' } as never;

    await handleInbound(ctx, manager, logger, sendTextOf(ctx));

    expect(followup).not.toHaveBeenCalled();
  });
});
