/**
 * /sessions 命令：目标解析与各子命令的输出
 *
 * manager 用替身，只验证「解析 → 调用 → 文案」这条链路；宿主交互细节由
 * session-admin.spec.ts 覆盖。一次性回执由命令出口统一交给发送层，
 * 这里按 handler 返回的 markdown 断言；当场发且带有效期的内容仍由 sendText 捕获。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { SessionManager, WorkspaceGroup, WorkspaceSession } from '../../../src/features/session/index.ts';
import type { Logger } from '../../../src/types.ts';
import { resolveSessionTarget, sessionsCommand } from '../../../src/features/commands/sessions.ts';
import { usageHint } from '../../../src/features/commands/args.ts';
import { matchSessionTarget } from '../../../src/features/session/session-id.ts';

const state = vi.hoisted(() => ({ sent: [] as string[] }));

const sendText = async (content: string, _ttlMs?: number): Promise<void> => {
  state.sent.push(content);
};

const config = ConfigSchema({ appId: 'app', appSecret: 'secret' } as QQTermConfig);
const logger: Logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

function entry(over: Partial<WorkspaceSession> = {}): WorkspaceSession {
  return {
    id: 'session-11111111-1111-1111-1111-111111111111',
    title: '修复登录 bug',
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
    current: false,
    live: false,
    running: false,
    liveJobs: 0,
    runningChildren: 0,
    isSeeded: false,
    archived: false,
    ...over,
  };
}

/** 一个工作区里的一组会话；列表只有一个数据源，用例直接注进 listWorkspaceGroups */
function groupsOf(...sessions: WorkspaceSession[]): WorkspaceGroup[] {
  return [{ id: 'a1b2c3d4-1111-4111-8111-111111111111', shortId: 'w:a1b2c3d4', title: 'repo', path: '/repo', missing: false, sessions }];
}

type ManagerStub = Partial<Record<
  'listWorkspaceGroups'
  | 'fillSessionDetails' | 'fillSessionTitles'
  | 'switchSession' | 'renameSessionWithOpen'
  | 'archiveSession' | 'unarchiveSession' | 'hasWorktree'
  | 'sessionReferencesAvailable' | 'setWorkspacePinned',
  unknown
>>;

function makeManager(over: ManagerStub = {}, options: { acceptAll?: boolean } = {}) {
  let acceptAll = options.acceptAll ?? false;
  const manager = {
    // 默认一个 repo 工作区里只有一条会话；用例直接注入 listWorkspaceGroups
    listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ workspace: 'repo' }))),
    fillSessionDetails: vi.fn(async () => {}),
    fillSessionTitles: vi.fn(async () => {}),
    resolveSessionTarget: vi.fn(async (raw: string) => {
      const entries = (await manager.listWorkspaceGroups()).flatMap((group) => group.sessions)
        .map((session) => ({ id: session.id, ...(session.title === undefined ? {} : { title: session.title }) }));
      const matched = matchSessionTarget(entries, raw);
      if (!matched.ok) return { ok: false as const, error: matched.error };
      return { ok: true as const, target: { sessionId: matched.entry.id, ...(matched.entry.title === undefined ? {} : { title: matched.entry.title }) } };
    }),
    switchSession: vi.fn(async () => ({ ok: true })),
    renameSessionWithOpen: vi.fn(async () => ({ ok: true, title: '改好的名字' })),
    archiveSession: vi.fn(async (id: string) => {
      const sessions = (await manager.listWorkspaceGroups()).flatMap((group) => group.sessions);
      return sessions.find((session) => session.id === id)?.archived
        ? { ok: true, alreadyArchived: true }
        : { ok: true };
    }),
    unarchiveSession: vi.fn(async (id: string) => {
      const sessions = (await manager.listWorkspaceGroups()).flatMap((group) => group.sessions);
      const found = sessions.find((session) => session.id === id);
      return found !== undefined && !found.archived ? { ok: true, notArchived: true } : { ok: true };
    }),
    // 默认没有跨会话引用：给了服务才该出现「引用」入口
    sessionReferencesAvailable: vi.fn(() => false),
    // 默认没有工作树；归档回执据此决定要不要交代清理策略
    hasWorktree: vi.fn(() => false),
    acceptsAllSessions: vi.fn(() => acceptAll),
    setAcceptAllSessions: vi.fn((enabled: boolean) => { acceptAll = enabled; }),
    ...over,
  };
  return manager as unknown as SessionManager;
}

function makeCtx(raw: string): CommandContext {
  return { name: '', raw, text: '' };
}

/** 跑一次命令，返回回执文本 */
async function run(manager: SessionManager, raw: string): Promise<string> {
  state.sent.length = 0;
  const command = sessionsCommand({ manager, config, logger, sendText });
  const result = await command.handler(makeCtx(raw));
  return typeof result === 'string' && result !== '' ? result : state.sent.at(-1) ?? '';
}

beforeEach(() => {
  state.sent.length = 0;
});

describe('resolveSessionTarget', () => {
  const entries = [
    entry({ id: 'session-aaaaaaaa-1' }),
    entry({ id: 'session-bbbbbbbb-2' }),
    entry({ id: 'session-aaaaaaaa-3' }),
  ];

  it('按短 id 取，数字不按序号解释', () => {
    expect(resolveSessionTarget(entries, '2').ok).toBe(false);
    const byId = resolveSessionTarget(entries, 's:bbbbbbbb');
    expect(byId.ok && byId.entry.id).toBe('session-bbbbbbbb-2');
  });

  it('纯数字目标按 id 前缀解析，短数字明确拒绝', () => {
    const digitId = 'session-12345678-1111-2222-3333-444444444444';
    const byDigits = resolveSessionTarget([entry({ id: digitId })], '12345678');
    expect(byDigits.ok && byDigits.entry.id).toBe(digitId);

    const short = resolveSessionTarget(entries, '9');
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.error).toContain('不能按序号选');
  });

  it('唯一前缀命中', () => {
    const result = resolveSessionTarget(entries, 'session-bbb');
    expect(result.ok && result.entry.id).toBe('session-bbbbbbbb-2');
  });

  it('歧义前缀要求写长', () => {
    const result = resolveSessionTarget(entries, 'session-aaaa');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('匹配到 2 个');
  });

  it('过短 id 与空参数都拒绝', () => {
    expect(resolveSessionTarget(entries, 'ses').ok).toBe(false);
    expect(resolveSessionTarget(entries, '').ok).toBe(false);
  });

  it('没有匹配时给出提示', () => {
    const result = resolveSessionTarget(entries, 'session-zzz');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('没有匹配');
  });

  it('列表里展示的 8 位短 id（带不带 # 都行）能命中', () => {
    const list = [entry({ id: 'session-3f2a9b1c-1111-2222-3333-444444444444' })];
    expect(resolveSessionTarget(list, '3f2a9b1c').ok).toBe(true);
    expect(resolveSessionTarget(list, 's:3f2a9b1c').ok).toBe(true);
    // s: 也能标在完整 id 上
    const byFull = resolveSessionTarget(entries, 's:session-bbbbbbbb-2');
    expect(byFull.ok && byFull.entry.id).toBe('session-bbbbbbbb-2');
  });

  it('全数字的短 id 不会被当成页码或序号', () => {
    const id = 'session-12345678-1111-2222-3333-444444444444';
    const result = resolveSessionTarget([entry({ id })], '12345678');
    expect(result.ok && result.entry.id).toBe(id);
  });
});

describe('/sessions 列表', () => {
  it('按工作区分组列出全部会话，状态入口标生成中与等任务', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa1111', title: '生成中的', running: true, live: true }),
        entry({ id: 'session-bbbb2222', title: '等任务的', liveJobs: 2 }),
        entry({ id: 'session-cccc3333', title: '空闲的' }),
      )),
    });

    const text = await run(manager, '');

    expect(text.startsWith('### 🗂 全部会话（1 个工作区 · 3 个会话）')).toBe(true);
    expect(text).toContain('<qqbot-cmd-input text="/new w:a1b2c3d4 -- " show="w:a1b2c3d4 · repo"/>');
    expect(text).toContain('<qqbot-cmd-input text="/sessions pin w:a1b2c3d4" show="置顶"/>');
    expect(text).toContain('show="s:aaaa1111 · 生成中的 · ');
    expect(text).toContain('text="/status s:aaaa1111" show="⚡ 状态"');
    expect(text).toContain('show="s:bbbb2222 · 等任务的 · ');
    expect(text).toContain('text="/status s:bbbb2222" show="⏳ 状态"');
    expect(text).toContain('show="s:cccc3333 · 空闲的 · ');
    expect(text).toContain('text="/status s:cccc3333" show="状态"');
    expect(text).not.toContain('📌');
    expect(text).not.toContain('持有');
    // 页脚常给「全部工作区」入口；没有归档会话就不给归档页入口
    expect(text.endsWith('<qqbot-cmd-input text="/sessions workspaces" show="全部工作区"/>')).toBe(true);
    expect(text).not.toContain('/sessions archived');
  });

  it('带工作树的会话在时间后单列 🌳，不与标题文本混在一起', async () => {
    const recent = Date.now() - 15_000;
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa1111', title: '有树的', worktree: true, updatedAt: recent }),
        entry({ id: 'session-bbbb2222', title: '明说没树', worktree: false, updatedAt: recent }),
        entry({ id: 'session-cccc3333', title: '还没查' }),
        entry({ id: 'session-dddd4444', title: '标题里的 🌳', worktree: false, updatedAt: recent }),
        entry({ id: 'session-eeee5555', title: '标题里的 🌳', worktree: true, updatedAt: recent }),
      )),
    });

    const text = await run(manager, '');
    const lineOf = (id: string): string => text.split('\n').find((line) => line.includes(id)) ?? '';

    expect(lineOf('s:aaaa1111')).toMatch(/show="s:aaaa1111 · 有树的 · \d+s 前 · 🌳"\/>/);
    expect(lineOf('s:bbbb2222')).toMatch(/show="s:bbbb2222 · 明说没树 · \d+s 前"\/>/);
    expect(lineOf('s:cccc3333')).toContain('show="s:cccc3333 · 还没查 · ');
    expect(lineOf('s:dddd4444')).toMatch(/show="s:dddd4444 · 标题里的 🌳 · \d+s 前"\/>/);
    expect(lineOf('s:eeee5555')).toMatch(/show="s:eeee5555 · 标题里的 🌳 · \d+s 前 · 🌳"\/>/);
    expect(lineOf('s:bbbb2222')).not.toContain('🌳');
    expect(lineOf('s:cccc3333')).not.toContain('🌳');
    expect(lineOf('s:dddd4444').match(/🌳/g)).toHaveLength(1);
    expect(lineOf('s:eeee5555').match(/🌳/g)).toHaveLength(2);
  });

  it('当前行只在行尾标 ✅，同样给回复入口', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa1111', title: '当前的', current: true }),
        entry({ id: 'session-bbbb2222', title: '别的' }),
      )),
    });

    const text = await run(manager, '');
    const lineOf = (id: string): string => text.split('\n').find((line) => line.includes(id)) ?? '';
    const nextLineOf = (id: string): string => {
      const lines = text.split('\n');
      const index = lines.findIndex((line) => line.includes(id));
      return index >= 0 ? lines[index + 1] ?? '' : '';
    };

    expect(lineOf('s:aaaa1111')).toContain('show="s:aaaa1111 · 当前的 · ');
    expect(lineOf('s:aaaa1111')).toContain('✅"/>');
    expect(nextLineOf('s:aaaa1111')).toContain('text="/to s:aaaa1111 -- " show="回复"');
    expect(nextLineOf('s:bbbb2222')).toContain('text="/to s:bbbb2222 -- " show="回复"');
    expect(lineOf('s:bbbb2222')).not.toContain('✅');
  });

  it('行尾给回复、回放、状态、任务、差异、停止与归档入口', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa1111', title: '生成中的', running: true, live: true }),
        entry({ id: 'session-bbbb2222', title: '未打开的会话' }),
      )),
    });

    const text = await run(manager, '');
    const lineOf = (id: string): string => text.split('\n').find((line) => line.includes(id)) ?? '';
    const nextLineOf = (id: string): string => {
      const lines = text.split('\n');
      const index = lines.findIndex((line) => line.includes(id));
      return index >= 0 ? lines[index + 1] ?? '' : '';
    };

    // 快捷动作另起一行，行首直接是动作，位置不随标题长短移动
    expect(lineOf('s:aaaa1111')).toContain('show="s:aaaa1111 · ');
    expect(nextLineOf('s:aaaa1111')).toContain(
      '<qqbot-cmd-input text="/to s:aaaa1111 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="/pull s:aaaa1111" show="回放"/>'
        + ' · <qqbot-cmd-input text="/status s:aaaa1111" show="⚡ 状态"/>'
        + ' · <qqbot-cmd-input text="/tasks s:aaaa1111" show="任务"/>'
        + ' · <qqbot-cmd-input text="/diff s:aaaa1111" show="差异"/>'
        + ' · <qqbot-cmd-input text="/stop s:aaaa1111" show="停止"/>'
        + ' · <qqbot-cmd-input text="/sessions archive s:aaaa1111" show="归档"/>',
    );
    // 还没打开的会话也照给，列表不区分打开与否；状态与停止恒定给出，不按是否在生成
    expect(text).toContain('\n<qqbot-cmd-input text="/to s:bbbb2222 -- " show="回复"');
    expect(lineOf('s:bbbb2222')).not.toContain('show="回复"');
    expect(nextLineOf('s:bbbb2222')).toContain('text="/to s:bbbb2222 -- " show="回复"');
    expect(nextLineOf('s:bbbb2222')).toContain('text="/pull s:bbbb2222" show="回放"');
    expect(nextLineOf('s:bbbb2222')).toContain('text="/diff s:bbbb2222" show="差异"');
    expect(nextLineOf('s:bbbb2222')).toContain('text="/status s:bbbb2222" show="状态"');
    expect(nextLineOf('s:bbbb2222')).toContain('text="/tasks s:bbbb2222" show="任务"');
    expect(nextLineOf('s:bbbb2222')).toContain('text="/stop s:bbbb2222" show="停止"');
    expect(nextLineOf('s:bbbb2222')).toContain('text="/sessions archive s:bbbb2222" show="归档"');
  });

  it('有跨会话引用服务时每行都给引用入口，当前行同样给', async () => {
    const manager = makeManager({
      sessionReferencesAvailable: vi.fn(() => true),
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa1111', title: '当前的', current: true }),
        entry({ id: 'session-bbbb2222', title: '别的' }),
      )),
    });

    const text = await run(manager, '');
    const lineOf = (id: string): string => text.split('\n').find((line) => line.includes(id)) ?? '';
    const nextLineOf = (id: string): string => {
      const lines = text.split('\n');
      const index = lines.findIndex((line) => line.includes(id));
      return index >= 0 ? lines[index + 1] ?? '' : '';
    };

    expect(nextLineOf('s:aaaa1111')).toContain('text="@s:aaaa1111 " show="引用"');
    // 引用与回复都不按当前会话区分
    expect(nextLineOf('s:aaaa1111')).toContain('text="/to s:aaaa1111 -- " show="回复"');
    expect(nextLineOf('s:bbbb2222')).toContain('text="@s:bbbb2222 " show="引用"');
  });

  it('空闲但名下有后台任务的会话在状态入口标 ⏳', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa1111', title: '等任务', liveJobs: 1 }),
        entry({ id: 'session-bbbb2222', title: '也在等', liveJobs: 3 }),
      )),
    });

    const text = await run(manager, '');

    expect(text).toContain('show="s:aaaa1111 · 等任务 · ');
    expect(text).toContain('\n<qqbot-cmd-input text="/to s:aaaa1111 -- " show="回复"');
    expect(text).toContain('show="s:bbbb2222 · 也在等 · ');
    expect(text).toContain('text="/status s:bbbb2222" show="⏳ 状态"');
    expect(text).toContain('text="/stop s:aaaa1111" show="停止"');
    expect(text).not.toContain('⚡');
  });

  it('空闲但有子会话在生成时也在状态入口标 ⏳', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa1111', title: '等子会话', runningChildren: 2 }),
      )),
    });

    const text = await run(manager, '');

    expect(text).toContain('show="s:aaaa1111 · 等子会话 · ');
    expect(text).toContain('text="/status s:aaaa1111" show="⏳ 状态"');
    expect(text).not.toContain('⚡');
  });

  it('卡片在等用户处理时状态入口标 ⏳，即使 agent 还在生成', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa1111', title: '等回答', running: true, pendingUserAction: 'question', liveJobs: 2 }),
      )),
    });

    const text = await run(manager, '');

    expect(text).toContain('text="/status s:aaaa1111" show="⏳ 状态"');
    expect(text).not.toContain('show="⚡ 状态"');
  });

  it('当前项不在当页时不标当前，翻到该页才在行尾标 ✅', async () => {
    const many = Array.from({ length: 13 }, (_, i) => entry({
      id: `session-${String(i).padStart(8, '0')}`,
      createdAt: 0,
      updatedAt: 1000,
      current: i === 12,
    }));
    const manager = makeManager({ listWorkspaceGroups: vi.fn(async () => groupsOf(...many)) });

    const page1 = await run(manager, '');
    expect(page1).not.toContain(' ✅');

    const page2 = await run(manager, '2');
    expect(page2.split('\n').find((line) => line.includes('s:00000012'))).toContain('✅"/>');
  });

  it('整份清单没有当前行时不标当前，也不读指针', async () => {
    // 指针还指着旧会话，但清单里已经没有这一条
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ title: '后台会话' }))),
      // 即使 manager 还能报出指针，列表也不该去读
      ...{ currentSessionId: vi.fn(() => 'session-dead0000') },
    });

    const text = await run(manager, '');

    expect(text).toContain('后台会话');
    expect(text).not.toContain('✅');
  });

  it('重启后还没打开的会话不加状态标记，不出现「待恢复」', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-cold1111', title: '旧会话', live: false, running: false }),
      )),
    });
    const text = await run(manager, '');

    expect(text).toContain('s:cold1111 · 旧会话 · ');
    expect(text).not.toContain('⚡');
    expect(text).not.toContain('待恢复');
  });

  it('跨工作区按工作区分组，行内不重复工作区名', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'a1b2c3d4-1111-4111-8111-111111111111',
          shortId: 'w:a1b2c3d4',
          title: 'repo',
          path: '/repo',
          missing: false,
          sessions: [entry({ id: 'session-aaaa1111', title: '本区会话', workspace: 'repo', updatedAt: 2000 })],
        },
        {
          id: 'b1b2c3d4-1111-4111-8111-111111111111',
          shortId: 'w:b1b2c3d4',
          title: 'docs',
          path: '/docs',
          missing: false,
          sessions: [entry({ id: 'session-bbbb2222', title: '别的项目', workspace: 'docs', updatedAt: 1000 })],
        },
      ]),
    });
    const text = await run(manager, '');

    expect(text).toContain('<qqbot-cmd-input text="/new w:a1b2c3d4 -- " show="w:a1b2c3d4 · repo"/>');
    expect(text).toContain('<qqbot-cmd-input text="/new w:b1b2c3d4 -- " show="w:b1b2c3d4 · docs"/>');
    expect(text).toContain('show="s:aaaa1111 · 本区会话 · ');
    expect(text).toContain('show="s:bbbb2222 · 别的项目 · ');
    expect(text).not.toContain('本区会话 · repo');
    expect(text.indexOf('show="w:a1b2c3d4 · repo"')).toBeLessThan(text.indexOf('show="w:b1b2c3d4 · docs"'));
  });

  it('没有会话的工作区不展示，只列有会话的工作区', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'ws-repo',
          title: 'repo',
          path: '/repo',
          missing: false,
          sessions: [entry({ workspace: 'repo' })],
        },
        { id: 'ws-empty', title: '空项目', path: '/empty', missing: false, sessions: [] },
      ]),
    });

    const text = await run(manager, '');

    expect(text).toContain('**repo**');
    expect(text).not.toContain('**空项目**');
    expect(text).not.toContain('/empty');
    expect(text.startsWith('### 🗂 全部会话（1 个工作区 · 1 个会话）')).toBe(true);
  });

  it('会话全部归档的工作区不在全部会话里留空标题', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'ws-repo',
          title: 'repo',
          path: '/repo',
          missing: false,
          sessions: [entry({ workspace: 'repo' })],
        },
        {
          id: 'ws-old',
          title: '旧项目',
          path: '/old',
          missing: false,
          sessions: [entry({
            id: 'session-cccc3333-1111-2222-3333-444444444444',
            title: '归档的活',
            workspace: '旧项目',
            archived: true,
          })],
        },
      ]),
    });

    const text = await run(manager, '');

    expect(text.startsWith('### 🗂 全部会话（1 个工作区 · 1 个会话）')).toBe(true);
    expect(text).not.toContain('**旧项目**');
    expect(text).not.toContain('/old');
    expect(text.endsWith('<qqbot-cmd-input text="/sessions archived" show="已归档"/>')).toBe(true);
  });

  it('全部会话都归档时不摆任何工作区，只留空态与页脚入口', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'ws-repo',
          title: 'repo',
          path: '/repo',
          missing: false,
          sessions: [entry({ workspace: 'repo', archived: true })],
        },
        {
          id: 'ws-docs',
          title: 'docs',
          path: '/docs',
          missing: false,
          sessions: [entry({
            id: 'session-dddd4444-1111-2222-3333-444444444444',
            title: '文档',
            workspace: 'docs',
            archived: true,
          })],
        },
      ]),
    });

    const text = await run(manager, '');

    expect(text.startsWith('### 🗂 全部会话（0 个工作区 · 0 个会话）')).toBe(true);
    expect(text).toContain('会话都已归档');
    expect(text).not.toContain('**repo**');
    expect(text).not.toContain('**docs**');
    expect(text).toContain('<qqbot-cmd-input text="/sessions workspaces" show="全部工作区"/>');
    expect(text.endsWith('<qqbot-cmd-input text="/sessions archived" show="已归档"/>')).toBe(true);
  });

  it('未分组下没有可展示的会话时不摆这一组，归档页仍列出', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'ws-1',
          title: 'repo',
          path: '/repo',
          missing: false,
          sessions: [entry({ id: 'session-live1111', title: '还开着' })],
        },
        {
          id: 'ungrouped',
          title: '未分组',
          path: '',
          missing: false,
          sessions: [entry({ id: 'session-gone1111', title: '旧会话', archived: true })],
        },
      ]),
    });

    const text = await run(manager, '');
    expect(text).not.toContain('**未分组**');
    expect(text.startsWith('### 🗂 全部会话（1 个工作区 · 1 个会话）')).toBe(true);

    const archivedText = await run(manager, 'archived');
    expect(archivedText).toContain('**未分组**');
    expect(archivedText).toContain('旧会话');
  });

  it('工作区目录不存在时组标题补一行警示', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-gone',
        title: 'gone',
        path: '/gone',
        missing: true,
        sessions: [entry({ title: '旧目录里的会话', workspace: 'gone' })],
      }]),
    });
    const text = await run(manager, '');

    expect(text).toContain('**gone**\n⚠️ 目录不存在');
    expect(text).not.toContain('/gone');
    expect(text).not.toContain('/sessions pin');
  });

  it('工作区标题把短 id 与标题做成新会话入口，不展示工作目录', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-repo',
        shortId: 'w:a1b2c3d4',
        title: 'repo',
        path: 'D:\\my_ws & co',
        missing: false,
        sessions: [entry({ workspace: 'repo' })],
      }]),
    });
    const text = await run(manager, '');

    expect(text).toContain(
      '<qqbot-cmd-input text="/new w:a1b2c3d4 -- " show="w:a1b2c3d4 · repo"/>',
    );
    expect(text).not.toContain('D:\\my_ws');
  });

  it('取不到短 id 的工作区不给置顶入口', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'path:C:\\my projects',
        title: '',
        path: 'C:\\my projects',
        missing: false,
        sessions: [entry()],
      }]),
    });

    const text = await run(manager, '');

    expect(text).toContain('\n未命名工作区\n');
    expect(text).not.toContain('C:\\my projects');
    expect(text).not.toContain('/sessions pin');
  });

  it('工作区标题重名时置顶入口靠各自短 id 区分', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        { id: 'a1b2c3d4-1111-4111-8111-111111111111', shortId: 'w:a1b2c3d4', title: 'dup', path: '/a', missing: false, sessions: [] },
        { id: 'b1b2c3d4-1111-4111-8111-111111111111', shortId: 'w:b1b2c3d4', title: 'dup', path: '/b', missing: false, sessions: [] },
      ]),
    });

    const text = await run(manager, 'workspaces');

    expect(text).toContain('text="/sessions pin w:a1b2c3d4"');
    expect(text).toContain('text="/sessions pin w:b1b2c3d4"');
    expect(text).not.toContain('/sessions pin dup');
  });

  it('未分组与目录不存在的工作区不给新会话入口', async () => {
    const ungrouped = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-none',
        title: '',
        path: '',
        missing: false,
        sessions: [entry()],
      }]),
    });
    const ungroupedText = await run(ungrouped, '');
    expect(ungroupedText).toContain('**未分组**');
    expect(ungroupedText).not.toContain('text="/new');
    expect(ungroupedText).not.toContain('/sessions pin');

    const gone = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-gone',
        title: 'gone',
        path: 'D:\\gone',
        missing: true,
        sessions: [entry()],
      }]),
    });
    const goneText = await run(gone, '');
    expect(goneText).toContain('**gone**\n⚠️ 目录不存在');
    expect(goneText).not.toContain('D:\\gone');
    expect(goneText).not.toContain('text="/new');
  });

  it('按会话分页，跨页行序连续且可用短 id 恢复', async () => {
    const many = Array.from({ length: 13 }, (_, i) => entry({
      id: `session-${String(i).padStart(8, '0')}`,
      title: `第${i + 1}个`,
      createdAt: 0,
      updatedAt: 1000,
    }));
    const manager = makeManager({ listWorkspaceGroups: vi.fn(async () => groupsOf(...many)) });

    const page1 = await run(manager, '');
    expect(page1).toContain('第 1/2 页 · <qqbot-cmd-input text="/sessions 2" show="下一页"/>');
    expect(page1).not.toContain('还有 3 个');

    const page2 = await run(manager, '2');
    expect(page2).toContain('第 2/2 页');
    expect(page2).toContain('s:00000010 · 第11个');
    expect(page2).toContain('<qqbot-cmd-input text="/sessions 1" show="上一页"/> · 第 2/2 页');
    expect(page2).not.toContain('show="下一页"');

    await run(manager, 'resume s:00000010');
    expect(manager.switchSession).toHaveBeenCalledWith('session-00000010');
  });

  it('没有会话时留空态与「全部工作区」入口', async () => {
    const manager = makeManager({ listWorkspaceGroups: vi.fn(async () => []) });
    const text = await run(manager, '');
    expect(text).toContain('### 🗂 全部会话（0 个工作区 · 0 个会话）');
    expect(text).toContain('还没有任何会话');
    expect(text).not.toContain('**repo**');
    expect(text).not.toContain('/sessions archived');
    expect(text.endsWith('<qqbot-cmd-input text="/sessions workspaces" show="全部工作区"/>')).toBe(true);
    expect(text.split('\n')).toHaveLength(5);
  });

  it('有归档会话时页脚给「全部工作区」与「已归档」入口', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa1111', title: '还开着' }),
        entry({ id: 'session-bbbb2222', title: '归档了', archived: true }),
      )),
    });
    const text = await run(manager, '');

    // 已归档的行不进列表，标题按可展示的会话计数
    expect(text.startsWith('### 🗂 全部会话（1 个工作区 · 1 个会话）')).toBe(true);
    expect(text).not.toContain('归档了');
    expect(text).toContain('<qqbot-cmd-input text="/sessions workspaces" show="全部工作区"/>');
    expect(text.endsWith('<qqbot-cmd-input text="/sessions archived" show="已归档"/>')).toBe(true);
    // 归档入口指向归档列表，没有无目标的归档动作
    expect(text).not.toContain('text="/sessions archive"');
  });

  it('/new 之后没有当前指针：不标当前', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ title: '后台会话' }))),
    });
    const text = await run(manager, '');

    expect(text).toContain('后台会话');
    expect(text).not.toContain('✅');
  });

  it('列举会话失败时回显原因而不是抛错', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => {
        throw new Error('sqlite malformed');
      }),
    });
    const text = await run(manager, '');
    expect(text).toContain('读取会话失败');
    expect(text).toContain('sqlite malformed');
  });
});

describe('/sessions pin', () => {
  it('按工作区短 id 置顶并写入管理器', async () => {
    const setWorkspacePinned = vi.fn();
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ workspace: 'repo' }))),
      setWorkspacePinned,
    });

    const text = await run(manager, 'pin w:a1b2c3d4');

    expect(text).toBe('✅ 已置顶工作区「repo」 · `w:a1b2c3d4`');
    expect(setWorkspacePinned).toHaveBeenCalledWith('a1b2c3d4-1111-4111-8111-111111111111', true);
  });

  it('绝对路径不再定位工作区', async () => {
    const setWorkspacePinned = vi.fn();
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ workspace: 'repo' }))),
      setWorkspacePinned,
    });

    const text = await run(manager, 'pin /repo');
    expect(text).toContain('没有匹配的工作区: `/repo`');
    expect(setWorkspacePinned).not.toHaveBeenCalled();
  });

  it('按工作区短 id 取消置顶', async () => {
    const setWorkspacePinned = vi.fn();
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'c1b2c3d4-1111-4111-8111-111111111111',
        shortId: 'w:c1b2c3d4',
        title: '带空格的',
        path: '/repo with space',
        missing: false,
        pinned: true,
        sessions: [entry({ workspace: '带空格的' })],
      }]),
      setWorkspacePinned,
    });

    const text = await run(manager, 'unpin w:c1b2c3d4');

    expect(text).toBe('✅ 已取消置顶工作区「带空格的」 · `w:c1b2c3d4`');
    expect(setWorkspacePinned).toHaveBeenCalledWith('c1b2c3d4-1111-4111-8111-111111111111', false);
  });

  it('已置顶再置顶 / 未置顶再取消都幂等，不写管理器', async () => {
    const setWorkspacePinned = vi.fn();
    const pinned = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'a1b2c3d4-1111-4111-8111-111111111111', shortId: 'w:a1b2c3d4', title: 'repo', path: '/repo', missing: false, pinned: true,
        sessions: [entry()],
      }]),
      setWorkspacePinned,
    });
    expect(await run(pinned, 'pin w:a1b2c3d4')).toBe('✅ 已置顶: repo · `w:a1b2c3d4`');

    const manager = makeManager({ setWorkspacePinned });
    expect(await run(manager, 'unpin w:a1b2c3d4')).toBe('✅ 这个工作区本来就没有置顶: repo · `w:a1b2c3d4`');
    expect(setWorkspacePinned).not.toHaveBeenCalled();
  });

  it('短 id 唯一前缀即可命中，前缀不区分大小写', async () => {
    const setWorkspacePinned = vi.fn();
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        { id: 'a1b2c3d4-1111-4111-8111-111111111111', shortId: 'w:a1b2c3d4', title: 'repo', path: '/a', missing: false, sessions: [] },
        { id: 'd4c3b2a1-1111-4111-8111-111111111111', shortId: 'w:d4c3b2a1', title: 'docs', path: '/d', missing: false, sessions: [] },
      ]),
      setWorkspacePinned,
    });

    expect(await run(manager, 'pin w:A1B2C3')).toBe('✅ 已置顶工作区「repo」 · `w:a1b2c3d4`');
    expect(setWorkspacePinned).toHaveBeenCalledWith('a1b2c3d4-1111-4111-8111-111111111111', true);
  });

  it('短 id 前缀有歧义时说明匹配到几个，不写管理器', async () => {
    const setWorkspacePinned = vi.fn();
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        { id: 'a1b2c3d4-1111-4111-8111-111111111111', shortId: 'w:a1b2c3d4', title: '甲', path: '/a', missing: false, sessions: [] },
        { id: 'a1b2c9ff-1111-4111-8111-111111111111', shortId: 'w:a1b2c9ff', title: '乙', path: '/b', missing: false, sessions: [] },
      ]),
      setWorkspacePinned,
    });

    const text = await run(manager, 'pin w:a1b2');

    expect(text).toContain('工作区短 id 匹配到 2 个工作区，多写几位再试');
    expect(text).toContain('show="全部工作区"');
    expect(setWorkspacePinned).not.toHaveBeenCalled();
  });

  it('目标写多段、没命中、写了名字或短 id 太短都回绝，并给全部工作区入口', async () => {
    const manager = makeManager();
    expect(await run(manager, 'pin two words')).toContain('工作区只能一段');

    const missing = await run(manager, 'pin nope');
    expect(missing).toContain('没有匹配的工作区: `nope`');
    expect(missing).toContain('show="全部工作区"');

    const byName = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'a1b2c3d4-1111-4111-8111-111111111111', shortId: 'w:a1b2c3d4', title: 'repo', path: '/a', missing: false, sessions: [],
      }]),
    });
    // 标题与目录名不参与匹配
    expect(await run(byName, 'pin repo')).toContain('没有匹配的工作区: `repo`');
    expect(await run(byName, 'pin w:a1b')).toContain('工作区短 id 至少 4 位: `w:a1b`');
    expect(await run(byName, 'pin w:a1b2c9')).toContain('没有匹配的工作区: `w:a1b2c9`');
  });

  it('取不到短 id 的工作区不能置顶', async () => {
    const setWorkspacePinned = vi.fn();
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'path:/legacy', title: '', path: '/legacy', missing: false, sessions: [],
      }]),
      setWorkspacePinned,
    });

    expect(await run(manager, 'pin w:a1b2c3d4')).toContain('没有匹配的工作区: `w:a1b2c3d4`');
    expect(await run(manager, 'pin /legacy')).toContain('没有匹配的工作区: `/legacy`');
    expect(setWorkspacePinned).not.toHaveBeenCalled();
  });

  it('置顶工作区没有会话也保留标题，且排在更近的工作区之前', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'b1b2c3d4-1111-4111-8111-111111111111',
          shortId: 'w:b1b2c3d4',
          title: '最近的',
          path: '/busy',
          missing: false,
          sessions: [entry({ id: 'session-busy1111', workspace: '最近的', updatedAt: Date.now() })],
        },
        {
          id: 'e1b2c3d4-1111-4111-8111-111111111111',
          shortId: 'w:e1b2c3d4',
          title: '空项目',
          path: '/empty',
          missing: false,
          pinned: true,
          sessions: [],
        },
      ]),
    });

    const text = await run(manager, '');

    expect(text.startsWith('### 🗂 全部会话（2 个工作区 · 1 个会话）')).toBe(true);
    expect(text).toContain('📌 <qqbot-cmd-input text="/new w:e1b2c3d4 -- " show="w:e1b2c3d4 · 空项目"/>');
    expect(text).toContain('<qqbot-cmd-input text="/sessions unpin w:e1b2c3d4" show="取消置顶"/>');
    expect(text).not.toContain('（暂无会话）');
    expect(text).toContain('show="取消置顶"/>\n\n<qqbot-cmd-input text="/new w:b1b2c3d4 -- " show="w:b1b2c3d4 · 最近的"/>');
    expect(text.indexOf('📌 <qqbot-cmd-input')).toBeLessThan(text.indexOf('show="w:b1b2c3d4 · 最近的"'));
  });

  it('置顶工作区里的会话全归档时仍保留标题，归档入口照给', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'ws-live',
          title: '还在用',
          path: '/live',
          missing: false,
          sessions: [entry({ workspace: '还在用' })],
        },
        {
          id: 'ws-old',
          title: '旧项目',
          path: '/old',
          missing: false,
          pinned: true,
          sessions: [entry({ id: 'session-old11111', workspace: '旧项目', archived: true })],
        },
      ]),
    });

    const text = await run(manager, '');

    expect(text.startsWith('### 🗂 全部会话（2 个工作区 · 1 个会话）')).toBe(true);
    expect(text).toContain('📌 **旧项目**');
    expect(text).not.toContain('（暂无会话）');
    expect(text.endsWith('show="已归档"/>')).toBe(true);
  });

  it('工作区视图把置顶工作区排在最前并标 📌', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        { id: 'a1b2c3d4-1111-4111-8111-111111111111', shortId: 'w:a1b2c3d4', title: '甲', path: '/a', missing: false, sessions: [] },
        { id: 'b1b2c3d4-1111-4111-8111-111111111111', shortId: 'w:b1b2c3d4', title: '乙', path: '/b', missing: false, pinned: true, sessions: [] },
      ]),
    });

    const text = await run(manager, 'workspaces');

    expect(text.startsWith('### 🗂 全部工作区（2 个）')).toBe(true);
    expect(text).toContain('📌 <qqbot-cmd-input text="/new w:b1b2c3d4 -- " show="w:b1b2c3d4 · 乙"/>');
    expect(text).toContain('<qqbot-cmd-input text="/sessions unpin w:b1b2c3d4" show="取消置顶"/>');
    expect(text).toContain('<qqbot-cmd-input text="/sessions pin w:a1b2c3d4" show="置顶"/>');
    expect(text.indexOf('📌 <qqbot-cmd-input')).toBeLessThan(text.indexOf('show="w:a1b2c3d4 · 甲"'));
  });
});

describe('/sessions workspaces', () => {
  it('只列工作区，不展示工作目录与会话信息', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'a1b2c3d4-1111-4111-8111-111111111111',
          shortId: 'w:a1b2c3d4',
          title: 'repo',
          path: '/repo',
          missing: false,
          sessions: [
            entry({ workspace: 'repo' }),
            entry({ id: 'session-22222222', workspace: 'repo' }),
          ],
        },
        { id: 'e1b2c3d4-1111-4111-8111-111111111111', shortId: 'w:e1b2c3d4', title: '空项目', path: '/empty', missing: false, sessions: [] },
      ]),
    });

    const text = await run(manager, 'workspaces');

    expect(text.startsWith('### 🗂 全部工作区（2 个）')).toBe(true);
    expect(text).toContain(
      '<qqbot-cmd-input text="/new w:a1b2c3d4 -- " show="w:a1b2c3d4 · repo"/>',
    );
    // 没有会话的工作区同样占一行，短 id 与标题仍是新会话入口
    expect(text).toContain(
      '<qqbot-cmd-input text="/new w:e1b2c3d4 -- " show="w:e1b2c3d4 · 空项目"/>',
    );
    expect(text).not.toContain('/repo');
    expect(text).not.toContain('/empty');
    expect(text).toContain('<qqbot-cmd-input text="/sessions pin w:e1b2c3d4" show="置顶"/>');
    // 只列工作区，不出现会话数量或会话行
    expect(text).not.toContain('个会话');
    expect(text).not.toContain('没有会话');
    expect(text.endsWith('<qqbot-cmd-input text="/sessions" show="全部会话"/>')).toBe(true);
  });

  it('目录不存在时补一行警示', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'f1b2c3d4-1111-4111-8111-111111111111',
        shortId: 'w:f1b2c3d4',
        title: 'gone',
        path: '/gone',
        missing: true,
        sessions: [],
      }]),
    });

    const text = await run(manager, 'workspaces');

    expect(text).toContain('**gone** · `w:f1b2c3d4` · <qqbot-cmd-input text="/sessions pin w:f1b2c3d4" show="置顶"/>\n⚠️ 目录不存在');
    expect(text).not.toContain('/gone');
  });

  it('按工作区分页，不按会话分页', async () => {
    const workspaces = Array.from({ length: 12 }, (_, index) => ({
      id: `ws-${index}`,
      title: `项目 ${index + 1}`,
      path: `/p${index + 1}`,
      missing: false,
      sessions: [],
    }));
    const manager = makeManager({ listWorkspaceGroups: vi.fn(async () => workspaces) });

    const page1 = await run(manager, 'workspaces');
    expect(page1).toContain('全部工作区（12 个）');
    expect(page1).toContain('**项目 1**');
    expect(page1).not.toContain('**项目 11**');
    expect(page1).toContain('<qqbot-cmd-input text="/sessions workspaces 2" show="下一页"/>');

    const page2 = await run(manager, 'workspaces 2');
    expect(page2).toContain('**项目 11**');
    expect(page2).toContain('**项目 12**');
    expect(page2).not.toContain('**项目 1** ·');
    expect(page2).toContain(
      '<qqbot-cmd-input text="/sessions workspaces 1" show="上一页"/> · 第 2/2 页',
    );
    expect(page2).not.toContain('show="下一页"');
  });

  it('没有工作区时只留空态；未分组不算工作区', async () => {
    const empty = makeManager({ listWorkspaceGroups: vi.fn(async () => []) });
    expect(await run(empty, 'workspaces')).toBe('### 🗂 全部工作区（0 个）\n\n还没有工作区');

    const ungrouped = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ungrouped',
        title: '未分组',
        path: '',
        missing: false,
        sessions: [entry()],
      }]),
    });
    expect(await run(ungrouped, 'workspaces')).toBe('### 🗂 全部工作区（0 个）\n\n还没有工作区');
  });
});

describe('/sessions workspace（workspaces 的别名）', () => {
  it('workspace 与 ws 都列出全部工作区', async () => {
    const workspaces = Array.from({ length: 11 }, (_, index) => ({
      id: `ws-${index}`,
      title: `项目 ${index + 1}`,
      path: `/p${index + 1}`,
      missing: false,
      sessions: [],
    }));
    const manager = makeManager({ listWorkspaceGroups: vi.fn(async () => workspaces) });

    const singular = await run(manager, 'workspace');
    expect(singular).toContain('全部工作区（11 个）');
    expect(singular).toContain('**项目 1**');

    expect(await run(manager, 'ws')).toContain('**项目 1**');

    // 带页码沿用同一套分页，翻页入口仍写规范名
    const page2 = await run(manager, 'workspace 2');
    expect(page2).toContain('**项目 11**');
    expect(page2).toContain('<qqbot-cmd-input text="/sessions workspaces 1" show="上一页"/> · 第 2/2 页');
  });
});

describe('/sessions archived', () => {
  it('只列已归档会话：按工作区分组，按钮带短 id', async () => {
    const archivedId = 'session-22222222-2222-2222-2222-222222222222';
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-cccc1111' }),
        entry({ id: archivedId, title: '旧需求', archived: true }),
      )),
    });

    const text = await run(manager, 'archived');

    expect(text.startsWith('### 🗄 已归档（1 个工作区 · 1 个会话）')).toBe(true);
    expect(text).toContain('旧需求');
    expect(text).toContain('<qqbot-cmd-input text="/new w:a1b2c3d4 -- " show="w:a1b2c3d4 · repo"/>');
    expect(text).not.toContain('/repo');
    expect(text.indexOf('show="w:a1b2c3d4 · repo"')).toBeLessThan(text.indexOf('text="/sessions unarchive s:22222222"'));
    expect(text).toContain('<qqbot-cmd-input text="/sessions unarchive s:22222222" show="s:22222222 · 旧需求');
    // 行里不再重复工作区
    expect(text).not.toContain('旧需求 · repo');
    expect(text).not.toMatch(/^1\. /m);
    // 未归档的会话不该出现在归档页
    expect(text).not.toContain('cccc1111');
    // 底部的返回入口也是链接
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="全部会话"/>');
  });

  it('多个工作区各自成组：组标题带路径，目录不存在时提示', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'ws-1',
          title: 'alpha',
          path: '/alpha',
          missing: false,
          sessions: [
            entry({ id: 'session-aaaa1111', title: '甲的归档', archived: true, workspace: 'alpha' }),
            entry({ id: 'session-live1111', title: '甲的工作中', workspace: 'alpha' }),
          ],
        },
        {
          id: 'ws-2',
          title: 'beta',
          path: '/beta',
          missing: true,
          sessions: [entry({ id: 'session-bbbb2222', title: '乙的归档', archived: true, workspace: 'beta' })],
        },
      ]),
    });

    const text = await run(manager, 'archived');

    expect(text.startsWith('### 🗄 已归档（2 个工作区 · 2 个会话）')).toBe(true);
    expect(text).toContain('**alpha**');
    expect(text).toContain('**beta**');
    expect(text).not.toContain('/alpha');
    expect(text).not.toContain('/beta');
    expect(text).toContain('⚠️ 目录不存在');
    // 未归档的会话不出现
    expect(text).not.toContain('甲的工作中');
    // 组与组之间空一行
    expect(text).toMatch(/\n\n\*\*beta\*\*/);
    expect(text).toContain('<qqbot-cmd-input text="/sessions unarchive s:aaaa1111"');
    expect(text).toContain('<qqbot-cmd-input text="/sessions unarchive s:bbbb2222"');
  });

  it('归档超过一页时给出下一页链接', async () => {
    const many = Array.from({ length: 13 }, (_, i) => entry({
      id: `session-${String(i).padStart(8, '0')}`,
      createdAt: 0,
      updatedAt: 1000,
      archived: true,
    }));
    const manager = makeManager({ listWorkspaceGroups: vi.fn(async () => groupsOf(...many)) });
    const text = await run(manager, 'archived');
    expect(text).toContain('第 1/2 页 · <qqbot-cmd-input text="/sessions archived 2" show="下一页"/>');
    expect(text).not.toContain('还有 3 个');

    const page2 = await run(manager, 'archived 2');
    expect(page2).toContain('<qqbot-cmd-input text="/sessions archived 1" show="上一页"/> · 第 2/2 页');
    expect(page2).toContain('第 2/2 页\n\n<qqbot-cmd-input text="/sessions" show="全部会话"/>');
  });

  it('没有归档时说明用法', async () => {
    const manager = makeManager();
    const text = await run(manager, 'archived');
    expect(text).toContain('### 🗄 已归档（0 个工作区 · 0 个会话）');
    expect(text).toContain('没有已归档的会话');
    expect(text).toContain('/sessions');
  });
});

describe('/sessions resume', () => {
  it('短 id 从全部会话里解析，不再分持有清单', async () => {
    const targetId = 'session-target01';
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'ws-repo',
          title: 'repo',
          path: '/repo',
          missing: false,
          sessions: [entry({ id: 'session-other01', title: '别的' })],
        },
        {
          id: 'ws-docs',
          title: 'docs',
          path: '/docs',
          missing: false,
          sessions: [entry({ id: targetId, title: '别的项目里的' })],
        },
      ]),
    });

    const text = await run(manager, 'resume s:target01');

    expect(manager.switchSession).toHaveBeenCalledWith(targetId);
    expect(text).toContain('s:target01');
  });

  it('按短 id 恢复并带上回复目标', async () => {
    const manager = makeManager();
    const text = await run(manager, 'resume s:11111111');

    expect(manager.switchSession).toHaveBeenCalledWith(entry().id);
    expect(text).toContain('已切换到会话');
    expect(text).toContain('`s:11111111`');
    expect(text).not.toContain('`session-`');
    // 只回一行：告诉切到了哪个会话，不追加历史/工作区说明
    expect(text.split('\n')).toHaveLength(1);
    expect(text).not.toContain('工作区');
  });

  it('恢复已归档会话也只回一行', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ archived: true }))),
      switchSession: vi.fn(async () => ({ ok: true, unarchived: true })),
    });
    const text = await run(manager, `resume ${entry().id}`);
    expect(text).toBe('✅ 已切换到会话「修复登录 bug」 · `s:11111111`（已取消归档）');
  });

  it('对当前会话再切换也照常回已切换到会话', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ current: true }))),
      switchSession: vi.fn(async () => ({ ok: true })),
    });
    expect(await run(manager, 'resume s:11111111')).toBe('✅ 已切换到会话「修复登录 bug」 · `s:11111111`');
    expect(manager.switchSession).toHaveBeenCalledWith(entry().id);
  });

  it('会话不存在 / 被别的端占用 / 切换失败各有明确文案', async () => {
    const missing = makeManager({ switchSession: vi.fn(async () => ({ ok: false, reason: 'not-found' })) });
    expect(await run(missing, 'resume s:11111111')).toContain('这个会话已不存在');

    const locked = makeManager({ switchSession: vi.fn(async () => ({ ok: false, reason: 'locked' })) });
    expect(await run(locked, 'resume s:11111111')).toContain('正在别的客户端运行');

    const failed = makeManager({
      switchSession: vi.fn(async () => ({ ok: false, reason: 'failed', message: 'ownership taken' })),
    });
    expect(await run(failed, 'resume s:11111111')).toContain('ownership taken');
  });

  it('目标解析失败时首行带 ⚠️，并给返回列表的链接', async () => {
    const text = await run(makeManager(), 'resume 99');

    expect(text.startsWith('⚠️ 不能按序号选')).toBe(true);
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="查看会话"/>');
    expect(text.split('\n')).toHaveLength(1);
  });
});

describe('/sessions rename', () => {
  it('按短 id 改会话，标题与接回参数整份交给 manager', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ id: 'session-held01' }))),
    });

    const text = await run(manager, 'rename s:held01 -- 新的 会话名');

    expect(manager.renameSessionWithOpen).toHaveBeenCalledWith('session-held01', '新的 会话名');
    expect(text).toBe('✅ 会话名已改为「改好的名字」 · `s:held01`');
  });

  it('没包引号又写成多段时按参数错误回绝', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ id: 'session-held01' }))),
    });

    expect(await run(manager, 'rename s:held01 新的 会话名')).toBe(`⚠️ 标题只能一段：有空格就用引号包起来，或写到 -- 之后${usageHint('sessions')}`);
    expect(manager.renameSessionWithOpen).not.toHaveBeenCalled();
  });

  it('标题带空格时加引号也照收，引号不进标题', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ id: 'session-held01' }))),
    });

    await run(manager, 'rename s:held01 "新的 会话名"');

    expect(manager.renameSessionWithOpen).toHaveBeenCalledWith('session-held01', '新的 会话名');
  });

  it('认不出的参数回绝，不当目标也不当标题', async () => {
    const manager = makeManager();
    expect(await run(manager, 'rename s:held01 --title 新名字')).toBe(`⚠️ 未知参数: --title${usageHint('sessions')}`);
    expect(manager.renameSessionWithOpen).not.toHaveBeenCalled();
  });

  it('冷会话也能从全部会话里解析：先接回来再改名', async () => {
    const id = 'session-cold1234';
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ id }))),
      renameSessionWithOpen: vi.fn(async () => ({ ok: true, title: '新名字' })),
    });

    const text = await run(manager, `rename ${id} 新名字`);

    expect(manager.renameSessionWithOpen).toHaveBeenCalledWith(id, '新名字');
    expect(text).toBe('✅ 会话名已改为「新名字」 · `s:cold1234`');
  });

  it('缺目标 / 缺新标题各给一行用法', async () => {
    const manager = makeManager();

    const missingTarget = await run(manager, 'rename');
    expect(missingTarget).toContain('缺少目标');
    expect(missingTarget.split('\n')).toHaveLength(1);

    const missingTitle = await run(manager, 'rename s:11111111');
    expect(missingTitle).toContain('缺少新标题');
    expect(missingTitle.split('\n')).toHaveLength(1);
    expect(manager.renameSessionWithOpen).not.toHaveBeenCalled();
  });

  it('目标解析失败时给返回列表的链接', async () => {
    const text = await run(makeManager(), 'rename 99 新名字');

    expect(text.startsWith('⚠️ 不能按序号选')).toBe(true);
    expect(text).toContain('查看会话');
  });

  it('标题为空 / 已关闭 / 已归档 / 被占用 / 已删除 / 其它失败各有文案', async () => {
    const invalid = makeManager({ renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'invalid' })) });
    expect(await run(invalid, 'rename s:11111111 x')).toBe('⚠️ 新标题不能为空');

    const closed = makeManager({ renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'not-live' })) });
    expect(await run(closed, 'rename s:11111111 x')).toBe('❌ 改名失败: 会话已关闭');

    const archived = makeManager({ renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'archived' })) });
    const archivedText = await run(archived, 'rename s:11111111 x');
    expect(archivedText).toContain('这个会话已归档');
    expect(archivedText).toContain('/sessions unarchive s:11111111');

    const locked = makeManager({ renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'locked' })) });
    expect(await run(locked, 'rename s:11111111 x')).toBe('⚠️ 这个会话正在别的客户端运行，先在那里关闭再改名');

    const absent = makeManager({ renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'not-found' })) });
    expect(await run(absent, 'rename s:11111111 x')).toContain('这个会话已不存在');

    const failed = makeManager({
      renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'failed', message: 'EIO' })),
    });
    expect(await run(failed, 'rename s:11111111 x')).toBe('❌ 改名失败: EIO');
  });
});

describe('/sessions archive', () => {
  it('按短 id 归档会话', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-held01', title: '要归档的' }),
      )),
    });

    const text = await run(manager, 'archive s:held01');

    expect(manager.archiveSession).toHaveBeenCalledWith('session-held01');
    expect(text).toContain('要归档的');
    // 没有工作树就不提清理
    expect(text).not.toContain('工作树随归档清理');
  });

  it('归档带工作树的会话：附一行清理策略', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ id: 'session-held01' }))),
      hasWorktree: vi.fn(() => true),
    });

    const text = await run(manager, 'archive s:held01');

    expect(text).toContain('> 💡 工作树随归档清理：干净则删目录，分支保留。');
  });

  it('不带目标时直接回绝，不再列归档候选', async () => {
    const manager = makeManager();
    const text = await run(manager, 'archive');

    expect(text).toBe(`⚠️ 缺少目标${usageHint('sessions')}`);
    expect(manager.archiveSession).not.toHaveBeenCalled();
  });

  it('归档成功后给出可恢复提示', async () => {
    const manager = makeManager();
    const text = await run(manager, 'archive s:11111111');

    expect(manager.archiveSession).toHaveBeenCalledWith(entry().id);
    expect(text).toContain('已归档「修复登录 bug」');
    expect(text).toContain('`s:11111111`');
    // 按钮自成一块：与 /status 的停止入口一致，回执与按钮之间空一行
    expect(text).toContain('`s:11111111`\n\n<qqbot-cmd-input text="/sessions unarchive s:11111111" show="取消归档"/>');
  });

  it('归档当前会话照常回已归档，不再提示已切到新会话', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ current: true }))),
      archiveSession: vi.fn(async () => ({ ok: true })),
    });
    const text = await run(manager, 'archive s:11111111');
    expect(text).toContain('已归档「修复登录 bug」');
    expect(text).not.toContain('当前聊天已切到新会话');
  });

  it('已经归档的会话不再重复写，并提示跳过', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-active' }),
        entry({ id: 'session-old', archived: true }),
      )),
    });
    const text = await run(manager, 'archive session-old');
    expect(text.startsWith('⚠️ 没有可归档的会话')).toBe(true);
    expect(text).toContain('本来就在归档里');
    expect(manager.archiveSession).toHaveBeenCalledWith('session-old');
  });

  it('会话仍在运行时如实报告', async () => {
    const manager = makeManager({
      archiveSession: vi.fn(async () => ({ ok: false, reason: 'busy', message: '会话仍在运行: generating' })),
    });
    const text = await run(manager, 'archive s:11111111');
    // 忙碌是自解释的：只给一句原因，不把宿主原文贴给用户
    expect(text).toContain('⚠️ 归档失败: 该会话还有工作在运行');
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="查看会话"/>');
  });

  it('英文逗号分隔批量归档，逐个执行并汇总', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa0001', title: '一' }),
        entry({ id: 'session-bbbb0002', title: '二' }),
        entry({ id: 'session-cccc0003', title: '三' }),
      )),
    });

    const text = await run(manager, 'archive s:aaaa0001,s:bbbb0002');

    expect(manager.archiveSession).toHaveBeenCalledTimes(2);
    expect(manager.archiveSession).toHaveBeenNthCalledWith(1, 'session-aaaa0001');
    expect(manager.archiveSession).toHaveBeenNthCalledWith(2, 'session-bbbb0002');
    expect(text).toContain('已归档 2 个会话');
    expect(text).toContain('✅ 1. 一');
    expect(text).toContain('✅ 2. 二');
    expect(text).toContain('<qqbot-cmd-input text="/sessions archived" show="已归档"/>');
    expect(manager.archiveSession).not.toHaveBeenCalledWith('session-cccc0003');
  });

  it('目标写成多段又没包引号时按参数错误回绝', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa0001' }),
        entry({ id: 'session-bbbb0002' }),
      )),
    });

    const text = await run(manager, 'archive s:aaaa0001 s:bbbb0002');

    expect(text).toContain('目标只能一段');
    expect(manager.archiveSession).not.toHaveBeenCalled();
  });

  it('整段目标可以写到 -- 之后', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa0001', title: '一' }),
        entry({ id: 'session-bbbb0002', title: '二' }),
      )),
    });

    const text = await run(manager, 'archive -- s:aaaa0001,s:bbbb0002');

    expect(manager.archiveSession).toHaveBeenCalledTimes(2);
    expect(text).toContain('已归档 2 个会话');
  });

  it('全角逗号与 id 混用也能识别，重复目标只执行一次', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa0001', title: '一' }),
        entry({ id: 'session-bbbb0002', title: '二' }),
      )),
    });

    const text = await run(manager, 'archive s:aaaa0001，session-aaaa0001,session-bbbb0002');

    expect(manager.archiveSession).toHaveBeenCalledTimes(2);
    expect(text).toContain('已归档 2 个会话');
  });

  it('批量里单个失败不影响其它，并在清单里标出原因', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-okkk0001', title: '好的' }),
        entry({ id: 'session-busy0002', title: '忙的' }),
      )),
      archiveSession: vi.fn(async (id: string) => (id === 'session-busy0002'
        ? { ok: false, reason: 'busy', message: '会话仍在运行：generating' }
        : { ok: true })),
    });

    const text = await run(manager, 'archive s:okkk0001,s:busy0002');

    expect(text).toContain('已归档 1 个会话，1 个失败');
    expect(text).toContain('✅ 1. 好的');
    expect(text).toContain('⚠️ 2. 忙的');
    expect(text).toContain('还有工作在运行');
  });

  it('批量全部失败时首行用警告，不写成「已归档 0 个」', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa0001', title: '一' }),
        entry({ id: 'session-bbbb0002', title: '二' }),
      )),
      archiveSession: vi.fn(async () => ({ ok: false, reason: 'busy', message: '会话仍在运行' })),
    });

    const text = await run(manager, 'archive s:aaaa0001,s:bbbb0002');
    expect(text.startsWith('⚠️ 2 个会话归档失败')).toBe(true);
    expect(text).not.toContain('已归档 0 个');
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="全部会话"/>');
  });

  it('部分目标无效时报告该条，其余照常执行', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ id: 'session-aaaa0001' }))),
    });

    const text = await run(manager, 'archive s:aaaa0001,s:nope0009');

    expect(manager.archiveSession).toHaveBeenCalledTimes(1);
    expect(text).toContain('没有匹配的会话');
    expect(text).toContain('已归档 1 个会话');
  });

  it('一次超过 10 个目标时直接拒绝', async () => {
    const manager = makeManager();
    const many = Array.from({ length: 11 }, (_, i) => `s:${String(i).padStart(8, '0')}`).join(',');
    const text = await run(manager, `archive ${many}`);
    expect(text).toContain('最多处理 10 个');
    expect(manager.archiveSession).not.toHaveBeenCalled();
  });
});

describe('/sessions unarchive', () => {
  it('按短 id 取消归档', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-cccc1111' }),
        entry({ id: 'session-22222222', title: '旧活儿', archived: true }),
      )),
    });
    const text = await run(manager, 'unarchive s:22222222');

    expect(manager.unarchiveSession).toHaveBeenCalledWith('session-22222222');
    expect(text).toContain('已取消归档');
    // 底部是统一的一行快捷入口：取消归档后会话重新可见，状态与停止入口都成立
    expect(text).toContain(
      '\n\n<qqbot-cmd-input text="/to s:22222222 -- " show="回复"/> · '
      + '<qqbot-cmd-input text="/pull s:22222222" show="回放"/> · '
      + '<qqbot-cmd-input text="/status s:22222222" show="状态"/> · '
      + '<qqbot-cmd-input text="/tasks s:22222222" show="任务"/> · '
      + '<qqbot-cmd-input text="/diff s:22222222" show="差异"/> · '
      + '<qqbot-cmd-input text="/sessions resume s:22222222" show="切换"/> · '
      + '<qqbot-cmd-input text="/stop s:22222222" show="停止"/> · '
      + '<qqbot-cmd-input text="/sessions archive s:22222222" show="归档"/>',
    );
  });

  it('有跨会话引用服务时，取消归档回执也给引用入口', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-cccc1111' }),
        entry({ id: 'session-22222222', title: '旧活儿', archived: true }),
      )),
      sessionReferencesAvailable: vi.fn(() => true),
    });
    const text = await run(manager, 'unarchive s:22222222');

    expect(text).toContain(
      '\n\n<qqbot-cmd-input text="/to s:22222222 -- " show="回复"/> · '
      + '<qqbot-cmd-input text="@s:22222222 " show="引用"/> · '
      + '<qqbot-cmd-input text="/pull s:22222222" show="回放"/> · '
      + '<qqbot-cmd-input text="/status s:22222222" show="状态"/> · '
      + '<qqbot-cmd-input text="/tasks s:22222222" show="任务"/> · '
      + '<qqbot-cmd-input text="/diff s:22222222" show="差异"/> · '
      + '<qqbot-cmd-input text="/sessions resume s:22222222" show="切换"/> · '
      + '<qqbot-cmd-input text="/stop s:22222222" show="停止"/> · '
      + '<qqbot-cmd-input text="/sessions archive s:22222222" show="归档"/>',
    );
  });

  it('纯短数字不按序号解释，直接拒绝', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-cccc1111' }),
        entry({ id: 'session-22222222', archived: true }),
      )),
    });
    const text = await run(manager, 'unarchive 1');
    expect(manager.unarchiveSession).not.toHaveBeenCalled();
    expect(text).toContain('不能按序号选');
  });

  it('目标不在清单里时如实回绝', async () => {
    const manager = makeManager();
    expect(await run(manager, 'unarchive 22222222')).toContain('没有匹配的会话');
  });

  it('目标没有归档时不重复操作', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-cccc1111' }),
        entry({ id: 'session-22222222', archived: true }),
      )),
    });
    const text = await run(manager, 'unarchive s:cccc1111');
    expect(manager.unarchiveSession).toHaveBeenCalledWith('session-cccc1111');
    expect(text).toContain('没有归档');
  });

  it('取消归档失败时如实报告', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(entry({ id: 'session-22222222', archived: true }))),
      unarchiveSession: vi.fn(async () => ({ ok: false, reason: 'failed', message: 'EIO' })),
    });
    const text = await run(manager, 'unarchive s:22222222');
    expect(text).toContain('取消归档失败');
    expect(text).toContain('EIO');
  });

  it('英文逗号分隔批量恢复', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa0001', title: '甲', archived: true }),
        entry({ id: 'session-bbbb0002', title: '乙', archived: true }),
        entry({ id: 'session-cccc0003', title: '当前' }),
      )),
    });

    const text = await run(manager, 'unarchive s:aaaa0001,s:bbbb0002');

    expect(manager.unarchiveSession).toHaveBeenCalledTimes(2);
    expect(manager.unarchiveSession).toHaveBeenNthCalledWith(1, 'session-aaaa0001');
    expect(manager.unarchiveSession).toHaveBeenNthCalledWith(2, 'session-bbbb0002');
    expect(text).toContain('已取消归档 2 个会话');
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="全部会话"/>');
  });

  it('目标写成多段又没包引号时按参数错误回绝', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa0001', archived: true }),
        entry({ id: 'session-bbbb0002', archived: true }),
      )),
    });

    const text = await run(manager, 'unarchive s:aaaa0001 s:bbbb0002');

    expect(text).toContain('目标只能一段');
    expect(manager.unarchiveSession).not.toHaveBeenCalled();
  });

  it('整段目标可以写到 -- 之后', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => groupsOf(
        entry({ id: 'session-aaaa0001', archived: true }),
        entry({ id: 'session-bbbb0002', archived: true }),
      )),
    });

    const text = await run(manager, 'unarchive -- s:aaaa0001,s:bbbb0002');

    expect(manager.unarchiveSession).toHaveBeenCalledTimes(2);
    expect(text).toContain('已取消归档 2 个会话');
  });
});

describe('其它入口', () => {
  it('help 用统一的用法页标题，并保留全部子命令入口', async () => {
    const text = await run(makeManager(), 'help');

    expect(text.startsWith('### 📖 /sessions 用法')).toBe(true);
    expect(text).toContain('/sessions workspaces');
    expect(text).toContain('/sessions resume');
    expect(text).toContain('/sessions archive');
    expect(text).toContain('/sessions unarchive');
  });

  it('不再保留 held 子命令', async () => {
    const text = await run(makeManager(), 'held');
    expect(text).toContain('未知子命令');
  });

  it('all / groups 不再是别名，按未知子命令回绝', async () => {
    for (const raw of ['all', 'groups']) {
      const text = await run(makeManager(), raw);
      expect(text).toBe(`⚠️ 未知子命令: ${raw}${usageHint('sessions')}`);
    }
  });

  it('未知子命令只回一行指引，不刷整屏用法', async () => {
    const text = await run(makeManager(), 'whatever');
    expect(text).toContain('未知子命令');
    expect(text).toContain('/help sessions');
    expect(text.split('\n').length).toBe(1);
    // 用法里不应出现 delete
    expect(text).not.toContain('/sessions delete');
  });

  it('缺少目标时给可点击的入口', async () => {
    const text = await run(makeManager(), 'resume');
    expect(text).toContain('缺少目标');
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="选择会话"/>');
    expect(text.split('\n').length).toBe(1);
  });
});

describe('/sessions 只为当前页补标题与工作树', () => {
  it('翻页时请求的明细只覆盖当前页会话', async () => {
    const sessions = Array.from({ length: 12 }, (_, index) => entry({
      id: `session-page${String(index + 1).padStart(4, '0')}`,
      title: undefined,
      updatedAt: 5000 - index,
    }));
    const fill = vi.fn(async () => {});
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-1', title: 'repo', path: '/repo', missing: false, sessions,
      }]),
      fillSessionDetails: fill,
    });

    await run(manager, '');
    expect(fill).toHaveBeenCalledTimes(1);
    expect(fill.mock.calls[0]?.[0]).toEqual(sessions.slice(0, 10));

    await run(manager, '2');
    expect(fill).toHaveBeenCalledTimes(2);
    expect(fill.mock.calls[1]?.[0]).toEqual(sessions.slice(10));
  });
});
