/**
 * `/to` 命令：目标解析、四条结果分支与「不改 current」的调用约定。
 *
 * manager 用替身，只验证命令拼装；会话获取与答案通道的细节由
 * session-admin.spec.ts / question-channel.spec.ts 覆盖。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { SessionManager, SessionRecord, WorkspaceGroup, WorkspaceSession } from '../../../src/features/session/index.ts';
import type { Logger } from '../../../src/types.ts';
import { toCommand } from '../../../src/features/commands/to.ts';
import { usageHint } from '../../../src/features/commands/args.ts';
import { matchSessionTarget, targetIdCandidate } from '../../../src/features/session/session-id.ts';
import type { InboundQuoteState } from '../../../src/platform/inbound-state.ts';
import type { Quote } from '../../../src/features/inbound.ts';

const state = vi.hoisted(() => ({ sent: [] as string[] }));

const sendText = async (content: string, _ttlMs?: number): Promise<void> => {
  state.sent.push(content);
};

const config = ConfigSchema({ appId: 'app', appSecret: 'secret' } as QQTermConfig);
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const TARGET = 'session-3f2a9b1c-1111-1111-1111-111111111111';
const CURRENT = 'session-9d2c4410-2222-2222-2222-222222222222';

/** 非当前会话回执底部的入口（顺序与 sessionLinkRow 一致） */
const TARGET_LINKS = [
  '<qqbot-cmd-input text="/to s:3f2a9b1c -- " show="回复"/>',
  '<qqbot-cmd-input text="/pull s:3f2a9b1c" show="回放"/>',
  '<qqbot-cmd-input text="/status s:3f2a9b1c" show="状态"/>',
  '<qqbot-cmd-input text="/tasks s:3f2a9b1c" show="任务"/>',
  '<qqbot-cmd-input text="/diff s:3f2a9b1c" show="差异"/>',
  '<qqbot-cmd-input text="/sessions resume s:3f2a9b1c" show="切换"/>',
  '<qqbot-cmd-input text="/stop s:3f2a9b1c" show="停止"/>',
  '<qqbot-cmd-input text="/sessions archive s:3f2a9b1c" show="归档"/>',
].join(' · ');

function entry(over: Partial<WorkspaceSession> = {}): WorkspaceSession {
  return {
    id: TARGET,
    title: '目标会话',
    createdAt: 1,
    updatedAt: 1,
    current: false,
    live: true,
    running: false,
    liveJobs: 0,
    runningChildren: 0,
    isSeeded: false,
    archived: false,
    ...over,
  };
}

function groups(sessions: WorkspaceSession[] = [entry()]): WorkspaceGroup[] {
  return [{ id: 'ws', title: 'repo', path: '/repo', missing: false, sessions }];
}

type SendToResult = Awaited<ReturnType<SessionManager['sendTo']>>;

function makeManager(over: {
  groups?: WorkspaceGroup[];
  sendTo?: SendToResult;
  live?: boolean;
  record?: SessionRecord;
  current?: boolean;
  canMutateQueue?: boolean;
  awaiting?: boolean;
  referenceable?: boolean;
} = {}) {
  const manager = {
    listWorkspaceGroups: vi.fn(async () => over.groups ?? groups()),
    resolveSessionTarget: vi.fn(async (raw: string, options: { acceptUnlisted?: 'live' | 'any' } = {}) => {
      const entries = (await manager.listWorkspaceGroups()).flatMap((group) => group.sessions)
        .map((session) => ({ id: session.id, ...(session.title === undefined ? {} : { title: session.title }) }));
      const matched = matchSessionTarget(entries, raw);
      if (matched.ok) {
        return { ok: true as const, target: { sessionId: matched.entry.id, ...(matched.entry.title === undefined ? {} : { title: matched.entry.title }) } };
      }
      const candidate = targetIdCandidate(raw);
      if (options.acceptUnlisted === 'live' && candidate !== undefined && manager.hasLiveSession(candidate)) {
        return { ok: true as const, target: { sessionId: candidate } };
      }
      return { ok: false as const, error: matched.error };
    }),
    fillSessionTitles: vi.fn(async (entries: { id: string; title?: string }[]) => {
      const sessions = (await manager.listWorkspaceGroups()).flatMap((group) => group.sessions);
      for (const item of entries) {
        if (item.title !== undefined) continue;
        const title = sessions.find((session) => session.id === item.id)?.title;
        if (title !== undefined) item.title = title;
      }
    }),
    hasLiveSession: vi.fn(() => over.live ?? true),
    findBySessionId: vi.fn(() => over.record),
    sessionTitle: vi.fn(async (id: string) => {
      if (over.record?.sessionId !== id) return undefined;
      const events = await over.record.agent.session.readEvents();
      const last = [...events].reverse().find((event) => event.type === 'session/title');
      return typeof last?.data?.title === 'string' ? last.data.title : undefined;
    }),
    isCurrentSession: vi.fn(() => over.current ?? false),
    sessionReferencesAvailable: vi.fn(() => over.referenceable ?? false),
    canMutateQueue: vi.fn(() => over.canMutateQueue ?? true),
    isAwaitingAnswer: vi.fn(() => over.awaiting ?? false),
    sendTo: vi.fn(async () => over.sendTo ?? { ok: true, kind: 'sent', sessionId: TARGET }),
  };
  return manager as unknown as SessionManager & typeof manager;
}

function makeCtx(raw: string, quote?: InboundQuoteState): CommandContext {
  return {
    name: '',
    raw,
    text: '',
    ...(quote === undefined ? {} : { quote: inboundQuoteOf(quote) }),
  };
}

/** 测试只关心引用正文：平台侧状态折成功能层引用 */
function inboundQuoteOf(quote: InboundQuoteState): Quote {
  return { text: quote.text ?? quote.entry?.content ?? '', truncated: false, attachments: [] };
}

async function run(manager: SessionManager, raw: string, quote?: InboundQuoteState): Promise<string> {
  state.sent.length = 0;
  const command = toCommand({ manager, config, logger, sendText });
  const result = await command.handler(makeCtx(raw, quote));
  return typeof result === 'string' ? result : state.sent.at(-1) ?? '';
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('/to', () => {
  it('没包引号又被切成多段时按参数错误回绝，不发送', async () => {
    const manager = makeManager();

    const text = await run(manager, 's:3f2a9b1c 旧 写法正文');

    expect(text).toBe(`⚠️ 正文只能一段：有空格就用引号包起来，或写到 -- 之后${usageHint('to')}`);
    expect(manager.sendTo).not.toHaveBeenCalled();
  });

  it('一段正文可以不带 --：没有空格的词原样发', async () => {
    const manager = makeManager();

    await run(manager, 's:3f2a9b1c hi');

    expect(manager.sendTo).toHaveBeenCalledWith(
      TARGET, 'hi',
    );
  });

  it('引号包住的正文算一段：空格留在正文里', async () => {
    const manager = makeManager();

    await run(manager, 's:3f2a9b1c "hello world"');

    expect(manager.sendTo).toHaveBeenCalledWith(
      TARGET, 'hello world',
    );
  });

  it('引号没闭合时回引号提示', async () => {
    const manager = makeManager();

    expect(await run(manager, 's:3f2a9b1c "hello')).toBe(`⚠️ 引号没有闭合${usageHint('to')}`);
    expect(manager.sendTo).not.toHaveBeenCalled();
  });

  it('-- 之后原样：引号也是正文的一部分', async () => {
    const manager = makeManager();

    await run(manager, 's:3f2a9b1c -- "hello world"');

    expect(manager.sendTo).toHaveBeenCalledWith(
      TARGET, '"hello world"',
    );
  });

  it('按短 id 找到目标，-- 之后整段是正文，且不改 current', async () => {
    const manager = makeManager();

    const text = await run(manager, 's:3f2a9b1c -- 继续修登录');

    expect(text).toBe(
      '✅ 已发送到「目标会话」 · `s:3f2a9b1c`\n\n'
        + TARGET_LINKS,
    );
    // 带链接的回执交给统一出口走 markdown
    expect(state.sent).toHaveLength(0);
    expect(manager.sendTo).toHaveBeenCalledWith(TARGET, '继续修登录');
  });

  it('-- 后面的正文不必包引号：dash 开头的词照原样发', async () => {
    const manager = makeManager();

    await run(manager, 's:3f2a9b1c -- --foo bar');

    expect(manager.sendTo).toHaveBeenCalledWith(
      TARGET, '--foo bar',
    );
  });

  it('只有 -- 时正文为空，与不带正文同一条路', async () => {
    const manager = makeManager({ sendTo: { ok: false, reason: 'empty', sessionId: TARGET } });

    expect(await run(manager, 's:3f2a9b1c --')).toContain('缺少文本');
    expect(manager.sendTo).toHaveBeenCalledWith(TARGET, '');
  });

  it('--foo 是认不出的参数，按未知参数回绝', async () => {
    const manager = makeManager();

    expect(await run(manager, 's:3f2a9b1c --foo')).toBe(`⚠️ 未知参数: --foo${usageHint('to')}`);
    expect(manager.sendTo).not.toHaveBeenCalled();
  });

  it('以 - 开头的正文要包引号，包住后原样发', async () => {
    const manager = makeManager();
    expect(await run(manager, 's:3f2a9b1c -x')).toBe(`⚠️ 未知参数: -x${usageHint('to')}`);

    await run(manager, 's:3f2a9b1c "-x"');

    expect(manager.sendTo).toHaveBeenCalledWith(
      TARGET, '-x',
    );
  });

  it('没有正文时 -- 可省：只给目标就是空正文', async () => {
    const manager = makeManager({ sendTo: { ok: true, kind: 'answer-mode', sessionId: TARGET } });

    expect(await run(manager, 's:3f2a9b1c')).toBe('💡 请发送回答: 「目标会话」 · `s:3f2a9b1c`');
    expect(manager.sendTo).toHaveBeenCalledWith(TARGET, '');
  });

  it('目标正在生成时按排队回执，带这条消息的插话入口', async () => {
    const manager = makeManager({
      current: true,
      sendTo: { ok: true, kind: 'queued', sessionId: TARGET, messageId: 'm-1' },
    });

    const text = await run(manager, 's:3f2a9b1c -- 继续修登录');

    expect(text).toContain('✅ 正在排队');
    expect(text).toContain('/steer s:3f2a9b1c m-1');
    expect(text).toContain('插话');
    // 命令的纯文本回复不渲染标签，排队回执必须走 markdown
    expect(state.sent.at(-1)).toBe(text);
  });

  it('没有引用服务时，当前会话也照常给回复、回放、状态、任务、差异、切换、停止与归档入口', async () => {
    const manager = makeManager({ current: true });

    const text = await run(manager, 's:3f2a9b1c -- 继续修登录');

    expect(text).toBe(
      '✅ 已发送到「目标会话」 · `s:3f2a9b1c`\n\n'
        + '<qqbot-cmd-input text="/to s:3f2a9b1c -- " show="回复"/> · '
        + '<qqbot-cmd-input text="/pull s:3f2a9b1c" show="回放"/> · '
        + '<qqbot-cmd-input text="/status s:3f2a9b1c" show="状态"/> · '
        + '<qqbot-cmd-input text="/tasks s:3f2a9b1c" show="任务"/> · '
        + '<qqbot-cmd-input text="/diff s:3f2a9b1c" show="差异"/> · '
        + '<qqbot-cmd-input text="/sessions resume s:3f2a9b1c" show="切换"/> · '
        + '<qqbot-cmd-input text="/stop s:3f2a9b1c" show="停止"/> · '
        + '<qqbot-cmd-input text="/sessions archive s:3f2a9b1c" show="归档"/>',
    );
    expect(state.sent).toHaveLength(0);
  });

  it('有跨会话引用服务时，当前会话的回执也给引用入口与全套入口', async () => {
    const manager = makeManager({ current: true, referenceable: true });

    const text = await run(manager, 's:3f2a9b1c -- 继续修登录');

    expect(text).toBe(
      '✅ 已发送到「目标会话」 · `s:3f2a9b1c`\n\n'
        + '<qqbot-cmd-input text="/to s:3f2a9b1c -- " show="回复"/> · '
        + '<qqbot-cmd-input text="@s:3f2a9b1c " show="引用"/> · '
        + '<qqbot-cmd-input text="/pull s:3f2a9b1c" show="回放"/> · '
        + '<qqbot-cmd-input text="/status s:3f2a9b1c" show="状态"/> · '
        + '<qqbot-cmd-input text="/tasks s:3f2a9b1c" show="任务"/> · '
        + '<qqbot-cmd-input text="/diff s:3f2a9b1c" show="差异"/> · '
        + '<qqbot-cmd-input text="/sessions resume s:3f2a9b1c" show="切换"/> · '
        + '<qqbot-cmd-input text="/stop s:3f2a9b1c" show="停止"/> · '
        + '<qqbot-cmd-input text="/sessions archive s:3f2a9b1c" show="归档"/>',
    );
  });

  it('目标正在生成且核心设为插话：回执说已插话并带目标标签与快捷入口', async () => {
    const manager = makeManager({
      current: true,
      sendTo: { ok: true, kind: 'steered', sessionId: TARGET, messageId: 'm-1' },
    });

    const text = await run(manager, 's:3f2a9b1c -- 继续修登录');

    expect(text).toBe(`✅ 已插话 · 「目标会话」 · \`s:3f2a9b1c\`\n\n${TARGET_LINKS}`);
    expect(text).not.toContain('/steer');
    expect(state.sent.at(-1)).toBe(text);
  });

  it('别的会话排队：回执带标题与短 id，不冒充当前会话', async () => {
    const manager = makeManager({
      canMutateQueue: false,
      sendTo: { ok: true, kind: 'queued', sessionId: TARGET, messageId: 'm-1' },
    });

    expect(await run(manager, 's:3f2a9b1c -- hi'))
      .toBe('✅ 正在排队 · 「目标会话」 · `s:3f2a9b1c`');
  });

  it('目标在等答案时回「已回答」，不冒充新 prompt', async () => {
    const manager = makeManager({ sendTo: { ok: true, kind: 'answered', sessionId: TARGET } });
    const text = await run(manager, `s:3f2a9b1c -- 2`);
    expect(text).toBe(
      '✅ 已回答「目标会话」 · `s:3f2a9b1c`\n\n'
        + TARGET_LINKS,
    );
    expect(state.sent).toHaveLength(0);
  });

  it('空文本 + 有待答问题时进入回答模式', async () => {
    const manager = makeManager({ sendTo: { ok: true, kind: 'answer-mode', sessionId: TARGET } });
    expect(await run(manager, 's:3f2a9b1c --')).toBe('💡 请发送回答: 「目标会话」 · `s:3f2a9b1c`');
    expect(manager.sendTo).toHaveBeenCalledWith(TARGET, '');
  });

  it('没有这个会话时给短 id 提示，不再让人先 resume', async () => {
    const manager = makeManager({ sendTo: { ok: false, reason: 'not-found', sessionId: TARGET } });
    const text = await run(manager, `s:3f2a9b1c -- hi`);
    expect(text).toContain('没有这个会话');
    expect(text).toContain('「目标会话」 · `s:3f2a9b1c`');
    expect(text).not.toContain('/sessions resume');
  });

  it('目标被别的客户端占着时给原因与下一步', async () => {
    const manager = makeManager({ sendTo: { ok: false, reason: 'locked', sessionId: TARGET } });
    const text = await run(manager, `s:3f2a9b1c -- hi`);
    expect(text).toContain('正在别处使用');
    expect(text).toContain('⚠️ 这个会话正在别处使用');
  });

  it('列表里没有、但有 live 会话时，名字从会话日志的标题取', async () => {
    const manager = makeManager({
      groups: groups([entry({ id: CURRENT })]),
      record: {
        sessionId: TARGET,
        agent: { session: { readEvents: async () => [{ type: 'session/title', data: { title: '日志标题' } }] } },
      } as unknown as SessionRecord,
    });
    const text = await run(manager, `${TARGET} -- hi`);
    expect(text).toBe(
      '✅ 已发送到「日志标题」 · `s:3f2a9b1c`\n\n'
        + TARGET_LINKS,
    );
  });

  it('空文本且没有待答问题时提示用法', async () => {
    const manager = makeManager({ sendTo: { ok: false, reason: 'empty', sessionId: TARGET } });
    expect(await run(manager, 's:3f2a9b1c --')).toContain('缺少文本');
  });

  it('已归档的目标拒绝，并给取消归档入口', async () => {
    const manager = makeManager({ sendTo: { ok: false, reason: 'archived', sessionId: TARGET } });
    const text = await run(manager, 's:3f2a9b1c -- hi');
    expect(text).toContain('该会话已归档');
    expect(text).toContain('/sessions unarchive s:3f2a9b1c');
    // 归档与否由会话层判定，命令不预读
    expect(manager.sendTo).toHaveBeenCalledTimes(1);
  });

  it('列表里没有、也没有 live agent 时给短 id 提示', async () => {
    const manager = makeManager({ groups: groups([entry({ id: CURRENT })]), live: false });
    const text = await run(manager, 's:3f2a9b1c -- hi');
    expect(text).toContain('没有匹配的会话');
  });

  it('缺少会话参数时给用法', async () => {
    const manager = makeManager();
    expect(await run(manager, '')).toContain('缺少会话');
    expect(manager.sendTo).not.toHaveBeenCalled();
  });

  it('带引用时把引用块拼在正文前面，回执不额外提引用', async () => {
    const manager = makeManager();

    const text = await run(manager, 's:3f2a9b1c -- 继续修登录', {
      source: 'msg_elements',
      text: '上次的报错栈',
    });

    expect(manager.sendTo).toHaveBeenCalledWith(
      TARGET,
      '[Quoted message begins]\n上次的报错栈\n[Quoted message ends]\n[Current message]\n继续修登录',
    );
    expect(text).toBe(
      '✅ 已发送到「目标会话」 · `s:3f2a9b1c`\n\n'
        + TARGET_LINKS,
    );
  });

  it('只有引用没有正文时，整条消息就是引用块', async () => {
    const manager = makeManager();

    await run(manager, 's:3f2a9b1c --', { source: 'msg_elements', text: '只有引用' });

    expect(manager.sendTo).toHaveBeenCalledWith(
      TARGET,
      '[Quoted message begins]\n只有引用\n[Quoted message ends]',
    );
  });

  it('目标在等回答时带引用整条拒绝，什么都不发', async () => {
    const manager = makeManager({
      awaiting: true,
      sendTo: { ok: true, kind: 'answered', sessionId: TARGET },
    });

    const text = await run(manager, 's:3f2a9b1c -- 2', { source: 'msg_elements', text: '引用原文' });

    expect(manager.sendTo).not.toHaveBeenCalled();
    expect(text).toBe('⚠️ 不支持带引用的答案');
  });

  it('引用取不到时什么都不发', async () => {
    const manager = makeManager();

    const text = await run(manager, 's:3f2a9b1c -- hi', { source: 'none' });

    expect(text).toBe('❌ 引用内容取不到，没有执行');
    expect(manager.sendTo).not.toHaveBeenCalled();
  });
});
