/**
 * /sessions 命令：目标解析与各子命令的输出
 *
 * manager 用替身，只验证「解析 → 调用 → 文案」这条链路；宿主交互细节由
 * session-admin.spec.ts 覆盖。输出统一走 sendMarkdownChunked（与 /model 一致），
 * 所以断言看捕获到的 markdown 文本，而不是 handler 返回值。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { ConfigSchema, type QQTermConfig } from '../../src/config.ts';
import type { SessionManager, WorkspaceSession } from '../../src/session/index.ts';
import type { Logger } from '../../src/types.ts';
import { resolveSessionTarget, sessionAdminAuth, sessionsCommand } from '../../src/commands/sessions.ts';

const state = vi.hoisted(() => ({ sent: [] as string[] }));

vi.mock('../../src/shared/send-helper.ts', () => ({
  sendMarkdownChunked: async (_ctx: unknown, content: string): Promise<void> => {
    state.sent.push(content);
  },
}));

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
    held: false,
    running: false,
    liveJobs: 0,
    isSeeded: false,
    archived: false,
    ...over,
  };
}

type ManagerStub = Partial<Record<
  'listWorkspaceSessions' | 'listHeldSessions' | 'listWorkspaceGroups'
  | 'currentSessionId' | 'switchSession' | 'renameSession' | 'renameSessionWithOpen' | 'archiveSession' | 'unarchiveSession' | 'directoryForAgent'
  | 'workspaceRegistryAvailable',
  unknown
>>;

function makeManager(over: ManagerStub = {}) {
  const list = (over.listWorkspaceSessions as (() => Promise<WorkspaceSession[]>) | undefined)
    ?? vi.fn(async () => [entry()]);
  const held = (over.listHeldSessions as (() => Promise<WorkspaceSession[]>) | undefined)
    ?? vi.fn(async () => (await list()).filter((item) => !item.archived));
  return {
    listWorkspaceSessions: list,
    listHeldSessions: held,
    // 分组视图默认与单工作区列表同源（测试里只关心命令层怎么用）
    listWorkspaceGroups: vi.fn(async () => [{
      id: 'ws-1',
      title: 'repo',
      path: '/repo',
      missing: false,
      // 真实 manager 会给每条补所属工作区标题，归档页靠它区分同名会话
      sessions: (await list()).map((item) => ({ ...item, workspace: 'repo' })),
    }]),
    fillSessionTitles: vi.fn(async () => {}),
    currentSessionId: vi.fn(() => undefined),
    switchSession: vi.fn(async () => ({ ok: true })),
    renameSession: vi.fn(() => ({ ok: true, title: '改好的名字' })),
    renameSessionWithOpen: vi.fn(async () => ({ ok: true, title: '改好的名字' })),
    archiveSession: vi.fn(async () => ({ ok: true })),
    unarchiveSession: vi.fn(async () => ({ ok: true })),
    directoryForAgent: vi.fn(() => undefined),
    // 默认有 workspaceRegistry；没有的部署由用例显式传 false
    workspaceRegistryAvailable: vi.fn(() => true),
    // 默认没有工作树；归档回执据此决定要不要交代清理策略
    hasWorktree: vi.fn(() => false),
    ...over,
  } as unknown as SessionManager;
}

function makeCtx(raw: string): SlashCommandHandlerContext {
  return {
    message: { senderId: 'user1', kind: 'c2c', messageId: 'm1' },
    command: { raw },
  } as unknown as SlashCommandHandlerContext;
}

/** 跑一次命令，返回实际发送的 markdown 文本 */
async function run(manager: SessionManager, raw: string): Promise<string> {
  state.sent.length = 0;
  const command = sessionsCommand({ manager, config, logger });
  const result = await command.handler(makeCtx(raw));
  // 输出统一走 markdown 通道，handler 只回 noop
  expect(result).toEqual({ kind: 'noop' });
  return state.sent.at(-1) ?? '';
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

  it('按短 id 取，不再支持序号', () => {
    expect(resolveSessionTarget(entries, '2').ok).toBe(false);
    const byId = resolveSessionTarget(entries, '#bbbbbbbb');
    expect(byId.ok && byId.entry.id).toBe('session-bbbbbbbb-2');
  });

  it('纯数字目标按 id 前缀解析，短数字明确拒绝', () => {
    const digitId = 'session-12345678-1111-2222-3333-444444444444';
    const byDigits = resolveSessionTarget([entry({ id: digitId })], '12345678');
    expect(byDigits.ok && byDigits.entry.id).toBe(digitId);

    const short = resolveSessionTarget(entries, '9');
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.error).toContain('序号已移除');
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
    expect(resolveSessionTarget(list, '#3f2a9b1c').ok).toBe(true);
    // # 也能标在完整 id 上
    const byFull = resolveSessionTarget(entries, '#session-bbbbbbbb-2');
    expect(byFull.ok && byFull.entry.id).toBe('session-bbbbbbbb-2');
  });

  it('全数字的短 id 不会被当成页码或序号', () => {
    const id = 'session-12345678-1111-2222-3333-444444444444';
    const result = resolveSessionTarget([entry({ id })], '12345678');
    expect(result.ok && result.entry.id).toBe(id);
  });
});

describe('/sessions 持有视图', () => {
  it('默认只列持有会话：按工作区分组，组内带状态，不编号', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [
        entry({
          id: 'session-cccc1111',
          current: true,
          held: true,
          running: true,
          title: '当前会话',
          workspace: 'repo',
          workspacePath: '/repo',
        }),
        entry({
          id: 'session-dddd2222',
          held: true,
          title: '旧会话',
          createdAt: Date.now() - 3 * 86_400_000,
          updatedAt: Date.now() - 3 * 86_400_000,
          workspace: 'repo',
          workspacePath: '/repo',
        }),
      ]),
      currentSessionId: vi.fn(() => 'session-cccc1111'),
    });

    const text = await run(manager, '');

    expect(text).toContain('### 🗂 工作中会话（1 个工作区 · 2 个会话）');
    expect(text).toContain('**repo** · <qqbot-cmd-input text="/new --dir /repo -- " show="/repo"/>');
    expect(text).not.toContain('未分组');
    // 状态图标放行首：只有生成中的行以 ⚡ 开头
    expect(text).toContain('show="⚡ #cccc1111 · 当前会话 · ');
    expect(text).toContain('show="#dddd2222 · 旧会话 · ');
    expect(text).not.toContain('⚡ #dddd2222');
    expect(text).not.toContain('空闲');
    expect(text).not.toMatch(/^\d+\. /m);
    expect(text).toMatch(/<qqbot-cmd-input text="\/sessions resume #cccc1111" show="⚡ #cccc1111 · 当前会话 · [^"]* ✅"\/>/);
    // 默认视图只列持有集合，不把工作区里的非持有会话混进来
    expect(text).not.toContain('修复登录 bug');
  });

  it('行尾给回复、状态、停止与归档入口：当前会话不重复给回复，没打开的会话同样给', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [
        entry({
          id: 'session-cccc1111',
          current: true,
          held: true,
          running: true,
          title: '当前会话',
          workspace: 'repo',
          workspacePath: '/repo',
        }),
        entry({
          id: 'session-dddd2222',
          held: true,
          live: true,
          running: true,
          title: '后台会话',
          workspace: 'repo',
          workspacePath: '/repo',
        }),
        entry({
          id: 'session-eeee3333',
          title: '未打开的会话',
          workspace: 'repo',
          workspacePath: '/repo',
        }),
      ]),
      currentSessionId: vi.fn(() => 'session-cccc1111'),
    });

    const text = await run(manager, '');
    const lineOf = (id: string): string => text.split('\n').find((line) => line.includes(id)) ?? '';

    // 已获取的后台会话：回复 + 回放 + 状态 + 停止 + 归档，与恢复按钮同一行
    expect(lineOf('#dddd2222')).toContain(
      '<qqbot-cmd-input text="/to #dddd2222 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="/pull #dddd2222" show="回放"/>'
        + ' · <qqbot-cmd-input text="/status #dddd2222" show="状态"/>'
        + ' · <qqbot-cmd-input text="/stop #dddd2222" show="停止"/>'
        + ' · <qqbot-cmd-input text="/sessions archive #dddd2222" show="归档"/>',
    );
    // 当前会话本来就在跟它说话，不给回复；回放自己的最近一条仍然有用
    expect(lineOf('#cccc1111')).not.toContain('show="回复"');
    expect(lineOf('#cccc1111')).toContain('text="/pull #cccc1111" show="回放"');
    expect(lineOf('#cccc1111')).toContain('text="/status #cccc1111" show="状态"');
    expect(lineOf('#cccc1111')).toContain('text="/stop #cccc1111" show="停止"');
    expect(lineOf('#cccc1111')).toContain('text="/sessions archive #cccc1111"');
    // 还没打开的会话也照给：列表不区分打开与否，点了由 /to 先把它接回来
    expect(lineOf('#eeee3333')).toContain('text="/to #eeee3333 -- " show="回复"');
    expect(lineOf('#eeee3333')).toContain('text="/sessions archive #eeee3333"');
    expect(lineOf('#eeee3333')).toContain('text="/pull #eeee3333" show="回放"');
    // 空闲会话没有可停的东西，不给停止入口
    expect(lineOf('#eeee3333')).not.toContain('show="停止"');
    // 空闲会话没有可看的状态变化，不给状态入口
    expect(lineOf('#eeee3333')).not.toContain('show="状态"');
  });

  it('空闲但名下有后台任务的会话标 ⏳，并给停止入口', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [
        entry({
          id: 'session-aaaa1111',
          current: true,
          held: true,
          live: true,
          running: false,
          liveJobs: 2,
          title: '等任务',
          workspace: 'repo',
          workspacePath: '/repo',
        }),
        entry({
          id: 'session-bbbb2222',
          held: true,
          live: true,
          running: false,
          liveJobs: 1,
          title: '也在等',
          workspace: 'repo',
          workspacePath: '/repo',
        }),
      ]),
      currentSessionId: vi.fn(() => 'session-aaaa1111'),
    });

    const text = await run(manager, '');
    const lineOf = (id: string): string => text.split('\n').find((line) => line.includes(id)) ?? '';

    expect(lineOf('#aaaa1111')).toContain('show="⏳ #aaaa1111 · 等任务 · ');
    expect(lineOf('#aaaa1111')).toContain('text="/stop #aaaa1111" show="停止"');
    expect(lineOf('#bbbb2222')).toContain('show="⏳ #bbbb2222 · 也在等 · ');
    expect(lineOf('#bbbb2222')).toContain('text="/stop #bbbb2222" show="停止"');
    expect(text).not.toContain('⚡');
  });

  it('当前不在持有列表时单独补一行', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [entry({ held: true, title: '后台会话' })]),
      currentSessionId: vi.fn(() => 'session-eeee3333'),
    });
    const text = await run(manager, '');

    // 指针指向的会话不在名单里：只给 id，不编状态，也不说成「待恢复」
    expect(text).toContain('**当前**: #eeee3333');
    expect(text).not.toContain('待恢复');
    expect(text).toContain('后台会话');
    expect(text).toContain('<qqbot-cmd-input text="/sessions resume #eeee3333" show="恢复当前"/>');
    // 不在列表里的当前项没有 ✅
    expect(text).not.toContain(' ✅');
  });

  it('重启后还没打开的会话不加状态标记，不出现「待恢复」', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [
        entry({ id: 'session-cold1111', title: '旧会话', held: false, live: false, running: false }),
      ]),
    });
    const text = await run(manager, '');

    expect(text).toContain('#cold1111 · 旧会话 · ');
    expect(text).not.toContain('⚡');
    expect(text).not.toContain('待恢复');
  });

  it('跨工作区的持有项按工作区分组，行内不重复工作区名', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [
        entry({
          id: 'session-aaaa1111',
          held: true,
          title: '本区会话',
          workspace: 'repo',
          workspacePath: '/repo',
        }),
        entry({
          id: 'session-bbbb2222',
          held: true,
          title: '别的项目',
          workspace: 'docs',
          workspacePath: '/docs',
        }),
      ]),
    });
    const text = await run(manager, '');

    // 组标题与 /sessions all 同一写法，组之间空行；行内不再重复工作区后缀
    expect(text).toContain('**repo** · <qqbot-cmd-input text="/new --dir /repo -- " show="/repo"/>');
    expect(text).toContain('**docs** · <qqbot-cmd-input text="/new --dir /docs -- " show="/docs"/>');
    expect(text).toContain('show="#aaaa1111 · 本区会话 · ');
    expect(text).toContain('show="#bbbb2222 · 别的项目 · ');
    expect(text).not.toContain('⚡');
    expect(text.indexOf('**repo**')).toBeLessThan(text.indexOf('**docs**'));
  });

  it('工作区目录不存在时组标题补一行警示', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [entry({
        held: true,
        title: '旧目录里的会话',
        workspace: 'gone',
        workspacePath: '/gone',
        workspaceMissing: true,
      })]),
    });
    const text = await run(manager, '');

    expect(text).toContain('**gone** · `/gone`\n⚠️ 目录不存在');
  });

  it('工作区标题只把路径做成新会话入口，名字保持纯文本', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [entry({
        held: true,
        workspace: 'repo',
        workspacePath: 'D:\\my_ws & co',
      })]),
    });
    const text = await run(manager, '');

    // 名字不参与链接；路径原样保留 `_`，属性里的 `&` 转义；带空格的值加引号，
    // 否则点下去 `--dir` 只剩前半截
    expect(text).toContain(
      '**repo** · <qqbot-cmd-input text="/new --dir &quot;D:\\my_ws &amp; co&quot; -- " show="D:\\my_ws &amp; co"/>',
    );
  });

  it('未分组与目录不存在的工作区不给新会话入口', async () => {
    const ungrouped = makeManager({
      listHeldSessions: vi.fn(async () => [entry({ held: true })]),
    });
    const ungroupedText = await run(ungrouped, '');
    expect(ungroupedText).toContain('**未分组**');
    expect(ungroupedText).not.toContain('text="/new');

    const gone = makeManager({
      listHeldSessions: vi.fn(async () => [entry({
        held: true,
        workspace: 'gone',
        workspacePath: 'D:\\gone',
        workspaceMissing: true,
      })]),
    });
    const goneText = await run(gone, '');
    expect(goneText).toContain('**gone** · `D:\\gone`');
    expect(goneText).not.toContain('text="/new');
  });

  it('当前项在别的页时只补当前行，不出现恢复入口', async () => {
    const many = Array.from({ length: 13 }, (_, i) => entry({
      id: `session-${String(i).padStart(8, '0')}`,
      held: true,
      current: i === 12,
    }));
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => many),
      currentSessionId: vi.fn(() => many[12]!.id),
    });

    const page1 = await run(manager, '');
    expect(page1).toContain('**当前**: #00000012');
    expect(page1).not.toContain('show="恢复当前"');
  });

  it('持有列表分页，跨页行序连续且可用短 id 恢复', async () => {
    const many = Array.from({ length: 13 }, (_, i) => entry({
      id: `session-${String(i).padStart(8, '0')}`,
      held: true,
      title: `第${i + 1}个`,
    }));
    const manager = makeManager({ listHeldSessions: vi.fn(async () => many) });

    const page1 = await run(manager, '');
    expect(page1).toContain('第 1/2 页 · <qqbot-cmd-input text="/sessions 2" show="下一页"/>');
    expect(page1).not.toContain('还有 3 个');

    const page2 = await run(manager, '2');
    expect(page2).toContain('第 2/2 页');
    expect(page2).toContain('#00000010 · 第11个');
    expect(page2).toContain('<qqbot-cmd-input text="/sessions 1" show="上一页"/> · 第 2/2 页');
    expect(page2).not.toContain('show="下一页"');

    await run(manager, 'resume #00000010');
    expect(manager.switchSession).toHaveBeenCalledWith(
      'c2c',
      'user1',
      'session-00000010',
      'user1',
      expect.objectContaining({ scope: 'c2c', targetId: 'user1' }),
    );
  });

  it('没有持有会话时只留归档与全部两个入口', async () => {
    const manager = makeManager({ listHeldSessions: vi.fn(async () => []) });
    const text = await run(manager, '');
    expect(text).toContain('工作中会话（0 个工作区 · 0 个会话）');
    expect(text).toContain('还没有工作中会话');
    expect(text).not.toContain('**repo**');
    expect(text).toContain('<qqbot-cmd-input text="/sessions archive" show="归档"/>');
    expect(text).toContain('<qqbot-cmd-input text="/sessions all" show="全部会话"/>');
    expect(text).not.toContain('/sessions workspace');
  });

  it('/new 之后没有当前指针：不补当前行，也不发「恢复当前」', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [entry({ held: true, title: '后台会话' })]),
      currentSessionId: vi.fn(() => undefined),
    });
    const text = await run(manager, '');

    expect(text).toContain('后台会话');
    expect(text).not.toContain('**当前**');
    expect(text).not.toContain('待恢复');
    expect(text).not.toContain('show="恢复当前"');
    expect(text).not.toContain(' ✅');
  });

  it('列举持有会话失败时回显原因而不是抛错', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => {
        throw new Error('sqlite malformed');
      }),
    });
    const text = await run(manager, '');
    expect(text).toContain('读取工作中会话失败');
    expect(text).toContain('sqlite malformed');
  });
});

describe('/sessions workspace（已移除）', () => {
  it('给出迁移指引，不再渲染工作区列表', async () => {
    const text = await run(makeManager(), 'workspace');
    expect(text).toContain('已移除');
    expect(text).toContain('<qqbot-cmd-input text="/sessions all" show="全部会话"/>');
    expect(text).not.toContain('工作区会话（');
  });

  it('别名 ws 与带页码的写法也走同一条提示', async () => {
    expect(await run(makeManager(), 'ws')).toContain('已移除');
    expect(await run(makeManager(), 'workspace 2')).toContain('已移除');
  });
});

describe('/sessions archived', () => {
  it('只列已归档会话：按工作区分组，按钮带短 id', async () => {
    const archivedId = 'session-22222222-2222-2222-2222-222222222222';
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-cccc1111' }),
        entry({ id: archivedId, title: '旧需求', archived: true }),
      ]),
    });

    const text = await run(manager, 'archived');

    expect(text.startsWith('### 🗄 已归档（1 个工作区 · 1 个会话）')).toBe(true);
    expect(text).toContain('旧需求');
    // 组标题与 /sessions all 同写法，按钮排在组标题之后
    expect(text).toContain('**repo** · `/repo`');
    expect(text.indexOf('**repo**')).toBeLessThan(text.indexOf('text="/sessions unarchive #22222222"'));
    expect(text).toContain(`<qqbot-cmd-input text="/sessions unarchive #22222222" show="#22222222 · 旧需求`);
    // 行里不再重复工作区
    expect(text).not.toContain('旧需求 · repo');
    expect(text).not.toMatch(/^1\. /m);
    // 默认列表里的会话不该出现在归档页
    expect(text).not.toContain('cccc1111');
    // 底部的返回入口也是链接
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="工作中会话"/>');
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
    expect(text).toContain('**alpha** · `/alpha`');
    expect(text).toContain('**beta** · `/beta`');
    expect(text).toContain('⚠️ 目录不存在');
    // 未归档的会话不出现
    expect(text).not.toContain('甲的工作中');
    // 组与组之间空一行
    expect(text).toMatch(/\n\n\*\*beta\*\*/);
    expect(text).toContain('<qqbot-cmd-input text="/sessions unarchive #aaaa1111"');
    expect(text).toContain('<qqbot-cmd-input text="/sessions unarchive #bbbb2222"');
  });

  it('归档超过一页时给出下一页链接', async () => {
    const many = Array.from({ length: 13 }, (_, i) => entry({
      id: `session-${String(i).padStart(8, '0')}`,
      archived: true,
    }));
    const manager = makeManager({ listWorkspaceSessions: vi.fn(async () => many) });
    const text = await run(manager, 'archived');
    expect(text).toContain('第 1/2 页 · <qqbot-cmd-input text="/sessions archived 2" show="下一页"/>');
    expect(text).not.toContain('还有 3 个');

    const page2 = await run(manager, 'archived 2');
    expect(page2).toContain('<qqbot-cmd-input text="/sessions archived 1" show="上一页"/> · 第 2/2 页');
    expect(page2).toContain('第 2/2 页\n\n<qqbot-cmd-input text="/sessions" show="工作中会话"/>');
  });

  it('没有归档时说明用法', async () => {
    const manager = makeManager();
    const text = await run(manager, 'archived');
    expect(text).toContain('### 🗄 已归档（0 个工作区 · 0 个会话）');
    expect(text).toContain('没有已归档的会话');
    expect(text).toContain('/sessions archive');
  });
});

describe('/sessions all', () => {
  it('持有会话只标 📌，不标当前', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-1',
        title: 'repo',
        path: '/repo',
        missing: false,
        sessions: [
          entry({ id: 'session-held', current: true, held: true, title: '持有会话', workspace: 'repo' }),
          entry({ id: 'session-cold', title: '冷会话', workspace: 'repo' }),
        ],
      }]),
    });

    const text = await run(manager, 'all');

    expect(text).toContain('#held');
    expect(text).toContain('持有会话 · 1m 前 · 📌');
    expect(text).toContain('冷会话');
    expect(text).not.toContain(' ✅');
    expect(text).not.toContain('生成中');
    expect(text).not.toContain('空闲');
    expect(text).not.toContain('⚡');
  });

  it('全部会话同样在行尾给回复、停止与归档入口', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-1',
        title: 'repo',
        path: '/repo',
        missing: false,
        sessions: [
          entry({ id: 'session-held', held: true, live: true, running: true, title: '持有会话', workspace: 'repo' }),
          entry({ id: 'session-cold', title: '未打开的会话', workspace: 'repo' }),
        ],
      }]),
    });

    const text = await run(manager, 'all');
    const lineOf = (id: string): string => text.split('\n').find((line) => line.includes(id)) ?? '';

    // 行首 ⚡ 与默认视图同一形态：/sessions all 也标生成中
    expect(lineOf('#held')).toContain('show="⚡ #held · ');
    expect(lineOf('#held')).toContain(
      '<qqbot-cmd-input text="/to #held -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="/pull #held" show="回放"/>'
        + ' · <qqbot-cmd-input text="/status #held" show="状态"/>'
        + ' · <qqbot-cmd-input text="/stop #held" show="停止"/>'
        + ' · <qqbot-cmd-input text="/sessions archive #held" show="归档"/>',
    );
    // 还没打开的会话也照给，列表不区分打开与否；它没在生成，不给停止
    expect(lineOf('#cold')).toContain('text="/to #cold -- " show="回复"');
    expect(lineOf('#cold')).toContain('text="/sessions archive #cold" show="归档"');
    expect(lineOf('#cold')).toContain('text="/pull #cold" show="回放"');
    expect(lineOf('#cold')).not.toContain('show="停止"');
    expect(lineOf('#cold')).not.toContain('show="状态"');
    expect(lineOf('#cold')).not.toContain('⚡');
  });

  it('按工作区分组列出：只给短 id，不编号', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'ws-1',
          title: 'dsh-qqterm',
          path: 'D:\\thirdparty\\dsh-qqterm',
          missing: false,
          sessions: [entry({ id: 'session-aaa11111', title: '仓库里的', workspace: 'dsh-qqterm' })],
        },
        {
          id: 'ws-2',
          title: 'default-workspace',
          path: 'C:\\Users\\me\\Documents\\deepseek-harness\\default-workspace',
          missing: true,
          sessions: [entry({ id: 'session-bbb22222', title: '默认项目里的', workspace: 'default-workspace' })],
        },
      ]),
    });

    const text = await run(manager, 'all');

    expect(text).toContain('全部会话（2 个工作区 · 2 个会话）');
    expect(text).toContain('**dsh-qqterm**');
    expect(text).toContain('**default-workspace**');
    expect(text).toContain(
      '**dsh-qqterm** · <qqbot-cmd-input text="/new --dir D:\\thirdparty\\dsh-qqterm -- " show="D:\\thirdparty\\dsh-qqterm"/>',
    );
    // 目录不存在时不给「新会话」入口
    expect(text).not.toContain('text="/new --dir C:');
    expect(text).toContain('⚠️ 目录不存在');
    // 所有视图都只用短 id，不编号
    expect(text).not.toMatch(/^\d+\. /m);
    expect(text).toContain('<qqbot-cmd-input text="/sessions resume #aaa11111"');
    expect(text).toContain('<qqbot-cmd-input text="/sessions resume #bbb22222"');
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="工作中会话"/>');
  });

  it('行内时间显示最近人类消息时间，不显示创建时间', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-1',
        title: 'repo',
        path: '/repo',
        missing: false,
        sessions: [entry({
          id: 'session-aaa11111',
          title: '很久以前建的',
          createdAt: Date.now() - 3 * 86_400_000,
          updatedAt: Date.now() - 5 * 60_000,
          workspace: 'repo',
        })],
      }]),
    });

    const text = await run(manager, 'all');

    expect(text).toContain('· 5m 前');
    expect(text).not.toContain('3d 前');
  });

  it('工作区按组内最近一条人类消息倒序，不跟随侧栏顺序', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'ws-old',
          title: '旧项目',
          path: '/old',
          missing: false,
          sessions: [entry({
            id: 'session-aaa11111',
            title: '旧会话',
            workspace: '旧项目',
            updatedAt: Date.now() - 120_000,
          })],
        },
        {
          id: 'ws-new',
          title: '新项目',
          path: '/new',
          missing: false,
          sessions: [entry({
            id: 'session-bbb22222',
            title: '新会话',
            workspace: '新项目',
            updatedAt: Date.now() - 30_000,
          })],
        },
      ]),
    });

    const text = await run(manager, 'all');

    // 侧栏把旧项目排在前面，列表仍按活跃顺序
    expect(text.indexOf('**新项目**')).toBeGreaterThan(-1);
    expect(text.indexOf('**新项目**')).toBeLessThan(text.indexOf('**旧项目**'));
  });

  it('同一时间按会话 id 升序，整组已归档的工作区沉底', async () => {
    const sameTime = Date.now() - 60_000;
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'ws-done',
          title: '收工的项目',
          path: '/done',
          missing: false,
          sessions: [entry({
            id: 'session-fff99999',
            title: '归档的会话',
            workspace: '收工的项目',
            archived: true,
            updatedAt: Date.now(),
          })],
        },
        {
          id: 'ws-b',
          title: '项目乙',
          path: '/b',
          missing: false,
          sessions: [entry({
            id: 'session-bbb22222',
            title: '乙会话',
            workspace: '项目乙',
            updatedAt: sameTime,
          })],
        },
        {
          id: 'ws-a',
          title: '项目甲',
          path: '/a',
          missing: false,
          sessions: [entry({
            id: 'session-aaa11111',
            title: '甲会话',
            workspace: '项目甲',
            updatedAt: sameTime,
          })],
        },
      ]),
    });

    const text = await run(manager, 'all');

    expect(text.indexOf('**项目甲**')).toBeLessThan(text.indexOf('**项目乙**'));
    // 归档行不参与活跃排序，整组只在末尾留标题（已归档数量不再展示）
    expect(text.indexOf('**项目乙**')).toBeLessThan(text.indexOf('**收工的项目**'));
    expect(text).not.toContain('全部已归档');
  });

  it('超过一页时按会话分页，页首仍重复所属工作区', async () => {
    const many = Array.from({ length: 13 }, (_, i) => entry({
      id: `session-${String(i).padStart(8, '0')}`,
      title: `第${i + 1}个`,
      workspace: 'repo',
    }));
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-1',
        title: 'repo',
        path: '/repo',
        missing: false,
        sessions: many,
      }]),
    });

    const page1 = await run(manager, 'all');
    expect(page1).toContain('第 1/2 页 · <qqbot-cmd-input text="/sessions all 2" show="下一页"/>');
    expect(page1).not.toContain('还有 3 个');

    const page2 = await run(manager, 'all 2');
    expect(page2).toContain('第 2/2 页');
    expect(page2).toContain('**repo**');
    expect(page2).toContain('#00000010 · 第11个');
    expect(page2).toContain('<qqbot-cmd-input text="/sessions all 1" show="上一页"/> · 第 2/2 页');
  });

  it('每页只为当前页的行补标题：最后一页的旧会话也显示真实标题', async () => {
    const many = Array.from({ length: 25 }, (_, i) => entry({
      id: `session-${String(i).padStart(8, '0')}`,
      title: undefined,
      workspace: 'repo',
    }));
    const fill = vi.fn(async (entries: WorkspaceSession[]) => {
      for (const item of entries) item.title = `第${Number(item.id.slice(-2)) + 1}个`;
    });
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-1',
        title: 'repo',
        path: '/repo',
        missing: false,
        sessions: many,
      }]),
      fillSessionTitles: fill,
    });

    const page3 = await run(manager, 'all 3');

    expect(fill).toHaveBeenCalledTimes(1);
    expect(fill.mock.calls[0]![0].map((item) => item.id)).toEqual([
      'session-00000020',
      'session-00000021',
      'session-00000022',
      'session-00000023',
      'session-00000024',
    ]);
    expect(page3).toContain('第 3/3 页');
    expect(page3).toContain('#00000024 · 第25个');
    expect(page3).not.toContain('未命名会话');
  });

  it('全部归档的工作区仍然列出，并指向归档页', async () => {
    const manager = makeManager({
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-1',
        title: '收工的项目',
        path: '/done',
        missing: false,
        sessions: [entry({ id: 'session-fff99999', archived: true, workspace: '收工的项目' })],
      }]),
    });
    const text = await run(manager, 'all');
    expect(text).toContain('**收工的项目**');
    // 只列工作区，不再报「N 个会话全部已归档」
    expect(text).not.toContain('全部已归档');
    expect(text).toContain('/sessions archived');
    // 已归档的行不进列表，也就不该出现任何快捷链接
    expect(text).not.toContain('#fff99999');
  });

  it('没有工作区会话时给出引导', async () => {
    const manager = makeManager({ listWorkspaceGroups: vi.fn(async () => []) });
    expect(await run(manager, 'all')).toContain('还没有任何会话');
  });
});

describe('/sessions resume', () => {
  it('短 id 按持有列表解析，而不是工作区列表', async () => {
    const heldId = 'session-held01';
    const workspaceId = 'session-work01';
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [entry({ id: workspaceId, title: '工作区里的' })]),
      listHeldSessions: vi.fn(async () => [entry({ id: heldId, held: true, title: '持有里的' })]),
    });

    const text = await run(manager, 'resume #held01');

    expect(manager.switchSession).toHaveBeenCalledWith(
      'c2c',
      'user1',
      heldId,
      'user1',
      expect.objectContaining({ scope: 'c2c', targetId: 'user1' }),
    );
    expect(text).toContain('#held01');
    expect(text).not.toContain('#work01');
  });

  it('持有会话不在全量清单里也能按 id 恢复', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [entry({ id: 'session-held01', held: true })]),
      listWorkspaceGroups: vi.fn(async () => []),
    });

    const text = await run(manager, 'resume #held01');

    expect(manager.switchSession).toHaveBeenCalledWith(
      'c2c',
      'user1',
      'session-held01',
      'user1',
      expect.objectContaining({ scope: 'c2c', targetId: 'user1' }),
    );
    expect(text).toContain('已切换到会话');
  });

  it('按短 id 恢复并带上回复目标', async () => {
    const manager = makeManager();
    const text = await run(manager, 'resume #11111111');

    expect(manager.switchSession).toHaveBeenCalledWith(
      'c2c',
      'user1',
      entry().id,
      'user1',
      expect.objectContaining({ scope: 'c2c', targetId: 'user1' }),
    );
    expect(text).toContain('已切换到会话');
    expect(text).toContain('`#11111111`');
    expect(text).not.toContain('`session-`');
    // 只回一行：告诉切到了哪个会话，不追加历史/工作区说明
    expect(text.split('\n')).toHaveLength(1);
    expect(text).not.toContain('工作区');
  });

  it('恢复已归档会话也只回一行', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [entry({ archived: true })]),
      switchSession: vi.fn(async () => ({ ok: true, unarchived: true })),
    });
    const text = await run(manager, `resume ${entry().id}`);
    expect(text).toBe('✅ 已切换到会话「修复登录 bug」 · `#11111111`（已取消归档）');
  });

  it('已是当前会话时直接提示', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [entry({ current: true })]),
    });
    expect(await run(manager, 'resume #11111111')).toBe('✅ 已是当前会话');
    expect(manager.switchSession).not.toHaveBeenCalled();
  });

  it('会话不存在 / 被别的端占用 / 切换失败各有明确文案', async () => {
    const missing = makeManager({ switchSession: vi.fn(async () => ({ ok: false, reason: 'not-found' })) });
    expect(await run(missing, 'resume #11111111')).toContain('这个会话已不存在');

    const locked = makeManager({ switchSession: vi.fn(async () => ({ ok: false, reason: 'locked' })) });
    expect(await run(locked, 'resume #11111111')).toContain('正在别的客户端运行');

    const failed = makeManager({
      switchSession: vi.fn(async () => ({ ok: false, reason: 'failed', message: 'ownership taken' })),
    });
    expect(await run(failed, 'resume #11111111')).toContain('ownership taken');
  });

  it('目标解析失败时首行带 ⚠️，并给返回列表的链接', async () => {
    const text = await run(makeManager(), 'resume 99');

    expect(text.startsWith('⚠️ 序号已移除')).toBe(true);
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="查看会话"/>');
    expect(text.split('\n')).toHaveLength(1);
  });
});

describe('/sessions rename', () => {
  it('按短 id 改已持有会话，标题与接回参数整份交给 manager', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [entry({ id: 'session-held01', held: true })]),
    });

    const text = await run(manager, 'rename #held01 -- 新的 会话名');

    expect(manager.renameSessionWithOpen).toHaveBeenCalledWith(
      'session-held01',
      '新的 会话名',
      'c2c',
      'user1',
      'user1',
      { scope: 'c2c', targetId: 'user1' },
    );
    expect(text).toBe('✅ 会话名已改为「改好的名字」 · `#held01`');
  });

  it('没包引号又写成多段时按参数错误回绝', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [entry({ id: 'session-held01', held: true })]),
    });

    expect(await run(manager, 'rename #held01 新的 会话名')).toBe('⚠️ 标题只能一段：有空格就用引号包起来，或写到 -- 之后 · 用法: /help sessions');
    expect(manager.renameSessionWithOpen).not.toHaveBeenCalled();
  });

  it('标题带空格时加引号也照收，引号不进标题', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [entry({ id: 'session-held01', held: true })]),
    });

    await run(manager, 'rename #held01 "新的 会话名"');

    expect(manager.renameSessionWithOpen).toHaveBeenCalledWith(
      'session-held01',
      '新的 会话名',
      'c2c',
      'user1',
      'user1',
      { scope: 'c2c', targetId: 'user1' },
    );
  });

  it('认不出的参数回绝，不当目标也不当标题', async () => {
    const manager = makeManager();
    expect(await run(manager, 'rename #held01 --title 新名字')).toBe('⚠️ 未知参数: --title · 用法: /help sessions');
    expect(manager.renameSessionWithOpen).not.toHaveBeenCalled();
  });

  it('id 可以从全量清单解析：冷会话先接回来再改名', async () => {
    const id = 'session-cold1234';
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => []),
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'ws-1',
        title: 'repo',
        path: '/repo',
        missing: false,
        sessions: [entry({ id })],
      }]),
      renameSessionWithOpen: vi.fn(async () => ({ ok: true, title: '新名字' })),
    });

    const text = await run(manager, `rename ${id} 新名字`);

    expect(manager.renameSessionWithOpen).toHaveBeenCalledWith(
      id,
      '新名字',
      'c2c',
      'user1',
      'user1',
      { scope: 'c2c', targetId: 'user1' },
    );
    expect(text).toBe('✅ 会话名已改为「新名字」 · `#cold1234`');
  });

  it('缺目标 / 缺新标题各给一行用法', async () => {
    const manager = makeManager();

    const missingTarget = await run(manager, 'rename');
    expect(missingTarget).toContain('缺少目标');
    expect(missingTarget.split('\n')).toHaveLength(1);

    const missingTitle = await run(manager, 'rename #11111111');
    expect(missingTitle).toContain('缺少新标题');
    expect(missingTitle.split('\n')).toHaveLength(1);
    expect(manager.renameSessionWithOpen).not.toHaveBeenCalled();
  });

  it('目标解析失败时给返回列表的链接', async () => {
    const text = await run(makeManager(), 'rename 99 新名字');

    expect(text.startsWith('⚠️ 序号已移除')).toBe(true);
    expect(text).toContain('查看会话');
  });

  it('标题为空 / 已关闭 / 已归档 / 被占用 / 已删除 / 其它失败各有文案', async () => {
    const invalid = makeManager({ renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'invalid' })) });
    expect(await run(invalid, 'rename #11111111 x')).toBe('⚠️ 新标题不能为空');

    const closed = makeManager({ renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'not-live' })) });
    expect(await run(closed, 'rename #11111111 x')).toBe('❌ 改名失败: 会话已关闭');

    const archived = makeManager({ renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'archived' })) });
    const archivedText = await run(archived, 'rename #11111111 x');
    expect(archivedText).toContain('这个会话已归档');
    expect(archivedText).toContain('/sessions unarchive #11111111');

    const locked = makeManager({ renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'locked' })) });
    expect(await run(locked, 'rename #11111111 x')).toBe('⚠️ 这个会话正在别的客户端运行，先在那里关闭再改名');

    const absent = makeManager({ renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'not-found' })) });
    expect(await run(absent, 'rename #11111111 x')).toContain('这个会话已不存在');

    const failed = makeManager({
      renameSessionWithOpen: vi.fn(async () => ({ ok: false, reason: 'failed', message: 'EIO' })),
    });
    expect(await run(failed, 'rename #11111111 x')).toBe('❌ 改名失败: EIO');
  });
});

describe('/sessions archive', () => {
  it('按短 id 归档持有会话', async () => {
    const heldId = 'session-held01';
    const workspaceId = 'session-work01';
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [entry({ id: workspaceId, title: '工作区里的' })]),
      listHeldSessions: vi.fn(async () => [entry({ id: heldId, held: true, title: '持有里的' })]),
    });

    const text = await run(manager, 'archive #held01');

    expect(manager.archiveSession).toHaveBeenCalledWith(heldId);
    expect(text).toContain('持有里的');
    // 没有工作树就不提清理
    expect(text).not.toContain('工作树随归档清理');
  });

  it('归档带工作树的会话：附一行清理策略', async () => {
    const manager = makeManager({
      listHeldSessions: vi.fn(async () => [entry({ id: 'session-held01', held: true })]),
      hasWorktree: vi.fn(() => true),
    });

    const text = await run(manager, 'archive #held01');

    expect(text).toContain('> 💡 工作树随归档清理：干净则删目录，分支保留。');
  });

  it('持有会话不在全量清单里也能按 id 归档', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => []),
      listWorkspaceGroups: vi.fn(async () => []),
      listHeldSessions: vi.fn(async () => [entry({ id: 'session-held01', held: true })]),
    });

    const text = await run(manager, 'archive #held01');

    expect(manager.archiveSession).toHaveBeenCalledWith('session-held01');
    expect(text).toContain('已归档');
  });

  it('不带目标时给出可点击的归档候选', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-aaaa0001', title: '甲', held: true, workspace: 'repo', workspacePath: 'D:\\repo' }),
        entry({ id: 'session-bbbb0002', title: '乙', workspace: 'repo', workspacePath: 'D:\\repo' }),
      ]),
    });

    const text = await run(manager, 'archive');

    expect(text.startsWith('### 🗄 归档候选（1 个工作区 · 2 个会话）')).toBe(true);
    expect(text).toContain('**repo** · `D:\\repo`');
    expect(text).toContain('<qqbot-cmd-input text="/sessions archive #aaaa0001" show="#aaaa0001 · 甲');
    expect(text).toContain('<qqbot-cmd-input text="/sessions archive #bbbb0002" show="#bbbb0002 · 乙');
    expect(text).toContain('· 📌');
    expect(text).not.toMatch(/^\d+\. /m);
    expect(text).not.toContain(' ✅');
    // 只是候选，不能点开就真的归档
    expect(manager.archiveSession).not.toHaveBeenCalled();
  });

  it('候选按工作区分组，组标题带路径，组内不再重复工作区名', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-cccc1111', title: '本区', workspace: 'repo', workspacePath: 'D:\\repo' }),
      ]),
      listHeldSessions: vi.fn(async () => [
        entry({ id: 'session-dddd2222', title: '别处', held: true, workspace: 'docs', workspacePath: 'D:\\docs' }),
      ]),
    });

    const text = await run(manager, 'archive');

    expect(text).toContain('### 🗄 归档候选（2 个工作区 · 2 个会话）');
    expect(text).toContain('**repo** · `D:\\repo`');
    expect(text).toContain('**docs** · `D:\\docs`');
    // 本工作区候选排在其它工作区的持有会话前面
    expect(text.indexOf('#cccc1111')).toBeLessThan(text.indexOf('#dddd2222'));
    // 工作区由组标题交代，行内不再重复，📌 仍是行尾
    expect(text).toMatch(/#dddd2222 · 别处 · [^"]* · 📌"/);
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="工作中会话"/>');
  });

  it('候选覆盖所有工作区，不只当前工作区', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => []),
      listHeldSessions: vi.fn(async () => []),
      listWorkspaceGroups: vi.fn(async () => [
        {
          id: 'ws-1',
          title: 'repo',
          path: 'D:\\repo',
          missing: false,
          sessions: [entry({ id: 'session-aaaa0001', title: '甲', workspace: 'repo', workspacePath: 'D:\\repo' })],
        },
        {
          id: 'ws-2',
          title: 'docs',
          path: 'D:\\docs',
          missing: false,
          sessions: [entry({ id: 'session-bbbb0002', title: '乙', workspace: 'docs', workspacePath: 'D:\\docs' })],
        },
      ]),
    });

    const text = await run(manager, 'archive');

    expect(text).toContain('### 🗄 归档候选（2 个工作区 · 2 个会话）');
    expect(text).toContain('**repo** · `D:\\repo`');
    expect(text).toContain('**docs** · `D:\\docs`');
    expect(text).toContain('text="/sessions archive #aaaa0001"');
    expect(text).toContain('text="/sessions archive #bbbb0002"');
  });

  it('候选超过一页时用页码翻页，第二页仍是同一份候选', async () => {
    const many = Array.from({ length: 13 }, (_, i) => entry({
      id: `session-${String(i).padStart(8, '0')}`,
      title: `第${i + 1}个`,
    }));
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => many),
      listHeldSessions: vi.fn(async () => []),
    });

    const page1 = await run(manager, 'archive');
    expect(page1).toContain('归档候选（1 个工作区 · 13 个会话）');
    expect(page1).toContain('第 1/2 页 · <qqbot-cmd-input text="/sessions archive 2" show="下一页"/>');
    expect(page1).not.toContain('还有 3 个');
    // 不再把「还有 N 个」错误地指向全部会话
    expect(page1).not.toContain('全部会话');

    const page2 = await run(manager, 'archive 2');
    expect(page2).toContain('第 2/2 页');
    expect(page2).toContain('#00000010 · 第11个');
    expect(page2).toContain('<qqbot-cmd-input text="/sessions archive 1" show="上一页"/> · 第 2/2 页');
  });

  it('归档成功后给出可恢复提示', async () => {
    const manager = makeManager();
    const text = await run(manager, 'archive #11111111');

    expect(manager.archiveSession).toHaveBeenCalledWith(entry().id);
    expect(text).toContain('已归档「修复登录 bug」');
    expect(text).toContain('`#11111111`');
    // 按钮自成一块：与 /status 的停止入口一致，回执与按钮之间空一行
    expect(text).toContain('`#11111111`\n\n<qqbot-cmd-input text="/sessions unarchive #11111111" show="取消归档"/>');
  });

  it('归档当前会话时提示已切到新会话', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [entry({ current: true })]),
      archiveSession: vi.fn(async () => ({ ok: true, remapped: 1 })),
    });
    expect(await run(manager, 'archive #11111111')).toContain('当前聊天已切到新会话');
  });

  it('已经归档的会话不再重复写，并提示跳过', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-active' }),
        entry({ id: 'session-old', archived: true }),
      ]),
    });
    const text = await run(manager, 'archive session-old');
    expect(text.startsWith('⚠️ 没有可归档的会话')).toBe(true);
    expect(text).toContain('本来就在归档里');
    expect(manager.archiveSession).not.toHaveBeenCalled();
  });

  it('会话仍在运行时如实报告', async () => {
    const manager = makeManager({
      archiveSession: vi.fn(async () => ({ ok: false, reason: 'busy', message: '会话仍在运行: generating' })),
    });
    const text = await run(manager, 'archive #11111111');
    // 忙碌是自解释的：只给一句原因，不把宿主原文贴给用户
    expect(text).toContain('⚠️ 归档失败: 该会话还有工作在运行');
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="查看会话"/>');
  });

  it('全部归档时提示没有可归档对象', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [entry({ archived: true })]),
    });
    expect(await run(manager, 'archive')).toContain('没有未归档的会话');
  });

  it('英文逗号分隔批量归档，逐个执行并汇总', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-aaaa0001', title: '一' }),
        entry({ id: 'session-bbbb0002', title: '二' }),
        entry({ id: 'session-cccc0003', title: '三' }),
      ]),
    });

    const text = await run(manager, 'archive #aaaa0001,#bbbb0002');

    expect(manager.archiveSession).toHaveBeenCalledTimes(2);
    expect(manager.archiveSession).toHaveBeenNthCalledWith(1, 'session-aaaa0001');
    expect(manager.archiveSession).toHaveBeenNthCalledWith(2, 'session-bbbb0002');
    expect(text).toContain('已归档 2 个会话');
    expect(text).toContain('✅ 1. 一');
    expect(text).toContain('✅ 2. 二');
    expect(text).toContain('<qqbot-cmd-input text="/sessions archived" show="查看已归档"/>');
    expect(manager.archiveSession).not.toHaveBeenCalledWith('session-cccc0003');
  });

  it('目标写成多段又没包引号时按参数错误回绝', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-aaaa0001' }),
        entry({ id: 'session-bbbb0002' }),
      ]),
    });

    const text = await run(manager, 'archive #aaaa0001 #bbbb0002');

    expect(text).toContain('目标只能一段');
    expect(manager.archiveSession).not.toHaveBeenCalled();
  });

  it('整段目标可以写到 -- 之后', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-aaaa0001', title: '一' }),
        entry({ id: 'session-bbbb0002', title: '二' }),
      ]),
    });

    const text = await run(manager, 'archive -- #aaaa0001,#bbbb0002');

    expect(manager.archiveSession).toHaveBeenCalledTimes(2);
    expect(text).toContain('已归档 2 个会话');
  });

  it('全角逗号与 id 混用也能识别，重复目标只执行一次', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-aaaa0001', title: '一' }),
        entry({ id: 'session-bbbb0002', title: '二' }),
      ]),
    });

    const text = await run(manager, 'archive #aaaa0001，session-aaaa0001,session-bbbb0002');

    expect(manager.archiveSession).toHaveBeenCalledTimes(2);
    expect(text).toContain('已归档 2 个会话');
  });

  it('批量里单个失败不影响其它，并在清单里标出原因', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-okkk0001', title: '好的' }),
        entry({ id: 'session-busy0002', title: '忙的' }),
      ]),
      archiveSession: vi.fn(async (id: string) => (id === 'session-busy0002'
        ? { ok: false, reason: 'busy', message: '会话仍在运行：generating' }
        : { ok: true })),
    });

    const text = await run(manager, 'archive #okkk0001,#busy0002');

    expect(text).toContain('已归档 1 个会话，1 个失败');
    expect(text).toContain('✅ 1. 好的');
    expect(text).toContain('⚠️ 2. 忙的');
    expect(text).toContain('还有工作在运行');
  });

  it('批量全部失败时首行用警告，不写成「已归档 0 个」', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-aaaa0001', title: '一' }),
        entry({ id: 'session-bbbb0002', title: '二' }),
      ]),
      archiveSession: vi.fn(async () => ({ ok: false, reason: 'busy', message: '会话仍在运行' })),
    });

    const text = await run(manager, 'archive #aaaa0001,#bbbb0002');
    expect(text.startsWith('⚠️ 2 个会话归档失败')).toBe(true);
    expect(text).not.toContain('已归档 0 个');
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="工作中会话"/>');
  });

  it('部分目标无效时报告该条，其余照常执行', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [entry({ id: 'session-aaaa0001' })]),
    });

    const text = await run(manager, 'archive #aaaa0001,#nope0009');

    expect(manager.archiveSession).toHaveBeenCalledTimes(1);
    expect(text).toContain('没有匹配的会话');
    expect(text).toContain('已归档 1 个会话');
  });

  it('一次超过 10 个目标时直接拒绝', async () => {
    const manager = makeManager();
    const many = Array.from({ length: 11 }, (_, i) => `#${String(i).padStart(8, '0')}`).join(',');
    const text = await run(manager, `archive ${many}`);
    expect(text).toContain('最多处理 10 个');
    expect(manager.archiveSession).not.toHaveBeenCalled();
  });
});

describe('/sessions unarchive', () => {
  it('按短 id 取消归档', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-cccc1111' }),
        entry({ id: 'session-22222222', title: '旧活儿', archived: true }),
      ]),
    });
    const text = await run(manager, 'unarchive #22222222');

    expect(manager.unarchiveSession).toHaveBeenCalledWith('session-22222222');
    expect(text).toContain('已取消归档');
    expect(text).toContain('\n\n<qqbot-cmd-input text="/sessions resume #22222222" show="继续会话"/>');
  });

  it('序号已移除，纯短数字直接拒绝', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-cccc1111' }),
        entry({ id: 'session-22222222', archived: true }),
      ]),
    });
    const text = await run(manager, 'unarchive 1');
    expect(manager.unarchiveSession).not.toHaveBeenCalled();
    expect(text).toContain('序号已移除');
  });

  it('没有归档时说明用法', async () => {
    const manager = makeManager();
    expect(await run(manager, 'unarchive 22222222')).toContain('没有已归档的会话');
  });

  it('目标没有归档时不重复操作', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-cccc1111' }),
        entry({ id: 'session-22222222', archived: true }),
      ]),
    });
    const text = await run(manager, 'unarchive #cccc1111');
    expect(manager.unarchiveSession).not.toHaveBeenCalled();
    expect(text).toContain('没有归档');
  });

  it('取消归档失败时如实报告', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [entry({ id: 'session-22222222', archived: true })]),
      unarchiveSession: vi.fn(async () => ({ ok: false, reason: 'failed', message: 'EIO' })),
    });
    const text = await run(manager, 'unarchive #22222222');
    expect(text).toContain('取消归档失败');
    expect(text).toContain('EIO');
  });

  it('英文逗号分隔批量恢复', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-aaaa0001', title: '甲', archived: true }),
        entry({ id: 'session-bbbb0002', title: '乙', archived: true }),
        entry({ id: 'session-cccc0003', title: '当前' }),
      ]),
    });

    const text = await run(manager, 'unarchive #aaaa0001,#bbbb0002');

    expect(manager.unarchiveSession).toHaveBeenCalledTimes(2);
    expect(manager.unarchiveSession).toHaveBeenNthCalledWith(1, 'session-aaaa0001');
    expect(manager.unarchiveSession).toHaveBeenNthCalledWith(2, 'session-bbbb0002');
    expect(text).toContain('已取消归档 2 个会话');
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="工作中会话"/>');
  });

  it('目标写成多段又没包引号时按参数错误回绝', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-aaaa0001', archived: true }),
        entry({ id: 'session-bbbb0002', archived: true }),
      ]),
    });

    const text = await run(manager, 'unarchive #aaaa0001 #bbbb0002');

    expect(text).toContain('目标只能一段');
    expect(manager.unarchiveSession).not.toHaveBeenCalled();
  });

  it('整段目标可以写到 -- 之后', async () => {
    const manager = makeManager({
      listWorkspaceSessions: vi.fn(async () => [
        entry({ id: 'session-aaaa0001', archived: true }),
        entry({ id: 'session-bbbb0002', archived: true }),
      ]),
    });

    const text = await run(manager, 'unarchive -- #aaaa0001,#bbbb0002');

    expect(manager.unarchiveSession).toHaveBeenCalledTimes(2);
    expect(text).toContain('已取消归档 2 个会话');
  });
});

describe('sessionAdminAuth', () => {
  const withAllow = ConfigSchema({
    appId: 'app',
    appSecret: 'secret',
    access: { owner: 'user1' },
  } as QQTermConfig);

  it('绑定用户放行', () => {
    expect(sessionAdminAuth(withAllow)({ message: { senderId: 'user1' } })).toBe(true);
  });

  it('其他用户拒绝', () => {
    expect(sessionAdminAuth(withAllow)({ message: { senderId: 'stranger' } })).not.toBe(true);
  });

  it('未配置 owner 时 fail-closed', () => {
    const denied = sessionAdminAuth(config)({ message: { senderId: 'user1' } });
    expect(denied).toBe('⚠️ 无权限执行此命令');
  });
});

describe('其它入口', () => {
  it('help 用统一的用法页标题，并保留全部子命令入口', async () => {
    const text = await run(makeManager(), 'help');

    expect(text.startsWith('### 📖 /sessions 用法')).toBe(true);
    expect(text).toContain('/sessions resume');
    expect(text).toContain('/sessions archive');
    expect(text).toContain('/sessions unarchive');
  });

  it('不再保留 held 子命令', async () => {
    const text = await run(makeManager(), 'held');
    expect(text).toContain('未知子命令');
  });

  it('未知子命令只回一行指引，不刷整屏用法', async () => {
    const text = await run(makeManager(), 'whatever');
    expect(text).toContain('未知子命令');
    expect(text).toContain('/help sessions');
    expect(text.split('\n').length).toBe(1);
    // 物理删除已下线，用法里不应再出现 delete
    expect(text).not.toContain('/sessions delete');
  });

  it('缺少目标时给可点击的入口', async () => {
    const text = await run(makeManager(), 'resume');
    expect(text).toContain('缺少目标');
    expect(text).toContain('<qqbot-cmd-input text="/sessions" show="选择会话"/>');
    expect(text.split('\n').length).toBe(1);
  });
});

describe('没有 workspaceRegistry 的部署', () => {
  function pathOnlyManager() {
    return makeManager({
      workspaceRegistryAvailable: vi.fn(() => false),
      listHeldSessions: vi.fn(async () => [
        // 没有 registry 时 manager 只给路径，不给工作区名
        entry({ held: true, id: 'session-aaaa0001', title: '当前的', workspacePath: '/repo', running: true }),
      ]),
      listWorkspaceGroups: vi.fn(async () => [{
        id: 'path:/repo',
        title: '',
        path: '/repo',
        missing: false,
        sessions: [entry({ id: 'session-aaaa0002', title: '冷会话' })],
      }]),
    });
  }

  it('/sessions 仍按目录分组，组标题只有路径、不给归档入口', async () => {
    const text = await run(pathOnlyManager(), '');

    expect(text).toContain('### 🗂 工作中会话（1 个工作区 · 1 个会话）');
    expect(text).toContain('show="/repo"');
    expect(text).toContain('⚡ #aaaa0001 · 当前的');
    expect(text).not.toContain('**repo**');
    expect(text).not.toContain('show="归档"');
    expect(text).toContain('show="全部会话"');
  });

  it('行尾仍给回复入口，但不给归档（命令不可用）', async () => {
    const text = await run(pathOnlyManager(), '');

    expect(text).toContain('text="/to #aaaa0001 -- " show="回复"');
    expect(text).not.toContain('text="/sessions archive');
  });

  it('/sessions all 仍按目录分组，组标题只有路径', async () => {
    const text = await run(pathOnlyManager(), 'all');

    expect(text).toContain('### 🗂 全部会话（1 个工作区 · 1 个会话）');
    expect(text).toContain('show="/repo"');
    expect(text).not.toContain('**repo**');
  });

  it('归档相关子命令按未知子命令处理，不调宿主归档', async () => {
    const manager = pathOnlyManager();
    for (const [raw, sub] of [
      ['archive', 'archive'],
      ['archived', 'archived'],
      ['unarchive #aaaa0001', 'unarchive'],
    ] as const) {
      const text = await run(manager, raw);
      expect(text).toContain(`未知子命令: ${sub}`);
    }
    expect(manager.archiveSession).not.toHaveBeenCalled();
    expect(manager.unarchiveSession).not.toHaveBeenCalled();
  });

  it('用法页不列归档子命令', async () => {
    const text = await run(pathOnlyManager(), 'help');
    expect(text).toContain('/sessions resume <id>');
    expect(text).not.toContain('/sessions archive');
    expect(text).not.toContain('/sessions unarchive');
  });
});
