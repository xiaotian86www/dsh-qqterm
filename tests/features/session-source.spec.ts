import { describe, it, expect } from 'vitest';
import type { SessionEvent } from '../../src/features/events.ts';
import {
  UNNAMED_SESSION_TITLE,
  createSessionPresenter,
  decorateSessionMessage,
  sessionArchiveLink,
  sessionDiffLink,
  sessionListLinks,
  sessionMessageLinks,
  sessionNewLinks,
  sessionReceiptLinks,
  sessionReferenceLink,
  sessionReplyLink,
  sessionResumeLink,
  sessionSourceHeader,
  sessionSteerLink,
  sessionStatusLink,
  sessionStopLink,
  sessionTasksLink,
  sessionTargetLabel,
  sessionTitleOf,
  sessionUnqueueLink,
  sourceTitle,
  queuedPromptReceipt,
  steeredPromptReceipt,
  unqueuedPromptReceipt,
} from '../../src/features/session-source.ts';

describe('sourceTitle', () => {
  it('压成单行并去掉 markdown / 标签字符', () => {
    expect(sourceTitle('  修\n登录 `v2` <b>  ')).toBe('修 登录 v2 b');
  });

  it('空标题用兜底名', () => {
    expect(sourceTitle(undefined)).toBe(UNNAMED_SESSION_TITLE);
    expect(sourceTitle('   ')).toBe(UNNAMED_SESSION_TITLE);
  });

  it('超长截断补省略号', () => {
    const title = sourceTitle('一'.repeat(40));
    expect(title.endsWith('…')).toBe(true);
    expect(title.length).toBeLessThanOrEqual(21);
  });
});

describe('来源行与尾部动作', () => {
  it('来源行独占一行，只留短 id 与标题（不带图标）', () => {
    expect(sessionSourceHeader('s:04de1556', '修登录'))
      .toBe('> `s:04de1556` · 修登录');
  });

  it('回复链接把 /to s:短id 填进输入框，标签写全动作、不再重复 id', () => {
    expect(sessionReplyLink('s:04de1556'))
      .toBe('<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>');
  });

  it('引用链接把 @s:短id 填进输入框', () => {
    expect(sessionReferenceLink('s:04de1556'))
      .toBe('<qqbot-cmd-input text="@s:04de1556 " show="引用"/>');
  });

  it('切换链接切回该会话，标签同样写全动作', () => {
    expect(sessionResumeLink('s:04de1556'))
      .toBe('<qqbot-cmd-input text="/sessions resume s:04de1556" show="切换"/>');
  });

  it('停止链接执行 /stop s:短id，不带尾随空格', () => {
    expect(sessionStopLink('s:04de1556'))
      .toBe('<qqbot-cmd-input text="/stop s:04de1556" show="停止"/>');
  });

  it('插话链接带上消息 id，执行 /steer s:短id <消息id>', () => {
    expect(sessionSteerLink('s:04de1556', 'm-1'))
      .toBe('<qqbot-cmd-input text="/steer s:04de1556 m-1" show="插话"/>');
  });

  it('插话链接的属性值做转义，消息 id 里的引号不破坏标签', () => {
    expect(sessionSteerLink('s:04de1556', 'm"1<2>'))
      .toBe('<qqbot-cmd-input text="/steer s:04de1556 m&quot;1&lt;2&gt;" show="插话"/>');
  });

  it('归档链接把 /sessions archive s:短id 直接执行', () => {
    expect(sessionArchiveLink('s:04de1556'))
      .toBe('<qqbot-cmd-input text="/sessions archive s:04de1556" show="归档"/>');
  });

  it('状态链接执行 /status s:短id，标签写状态', () => {
    expect(sessionStatusLink('s:04de1556'))
      .toBe('<qqbot-cmd-input text="/status s:04de1556" show="状态"/>');
  });

  it('差异链接执行 /diff s:短id，标签写差异', () => {
    expect(sessionDiffLink('s:04de1556'))
      .toBe('<qqbot-cmd-input text="/diff s:04de1556" show="差异"/>');
  });

  it('任务链接执行 /tasks s:短id，标签写任务', () => {
    expect(sessionTasksLink('s:04de1556'))
      .toBe('<qqbot-cmd-input text="/tasks s:04de1556" show="任务"/>');
  });

  it('消息尾部给完整入口；没有引用与归档时省略这两项', () => {
    expect(sessionMessageLinks('s:04de1556'))
      .toBe('<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="/pull s:04de1556" show="回放"/>'
        + ' · <qqbot-cmd-input text="/status s:04de1556" show="状态"/>'
        + ' · <qqbot-cmd-input text="/tasks s:04de1556" show="任务"/>'
        + ' · <qqbot-cmd-input text="/diff s:04de1556" show="差异"/>'
        + ' · <qqbot-cmd-input text="/sessions resume s:04de1556" show="切换"/>'
        + ' · <qqbot-cmd-input text="/stop s:04de1556" show="停止"/>');
  });

  it('消息尾部有引用与归档时按固定顺序补齐', () => {
    expect(sessionMessageLinks('s:04de1556', {
      referenceable: true,
      archivable: true,
    }))
      .toBe('<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="@s:04de1556 " show="引用"/>'
        + ' · <qqbot-cmd-input text="/pull s:04de1556" show="回放"/>'
        + ' · <qqbot-cmd-input text="/status s:04de1556" show="状态"/>'
        + ' · <qqbot-cmd-input text="/tasks s:04de1556" show="任务"/>'
        + ' · <qqbot-cmd-input text="/diff s:04de1556" show="差异"/>'
        + ' · <qqbot-cmd-input text="/sessions resume s:04de1556" show="切换"/>'
        + ' · <qqbot-cmd-input text="/stop s:04de1556" show="停止"/>'
        + ' · <qqbot-cmd-input text="/sessions archive s:04de1556" show="归档"/>');
  });

  it('回执只给常用入口，引用随能力出现，并以更多结尾', () => {
    expect(sessionReceiptLinks('s:04de1556'))
      .toBe('<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="/status s:04de1556" show="状态"/>'
        + ' · <qqbot-cmd-input text="/sessions resume s:04de1556" show="切换"/>'
        + ' · <qqbot-cmd-input text="/stop s:04de1556" show="停止"/>'
        + ' · <qqbot-cmd-input text="/sessions archive s:04de1556" show="归档"/>'
        + ' · <qqbot-cmd-input text="/actions s:04de1556" show="更多"/>');
    expect(sessionReceiptLinks('s:04de1556', true))
      .toBe('<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="@s:04de1556 " show="引用"/>'
        + ' · <qqbot-cmd-input text="/status s:04de1556" show="状态"/>'
        + ' · <qqbot-cmd-input text="/sessions resume s:04de1556" show="切换"/>'
        + ' · <qqbot-cmd-input text="/stop s:04de1556" show="停止"/>'
        + ' · <qqbot-cmd-input text="/sessions archive s:04de1556" show="归档"/>'
        + ' · <qqbot-cmd-input text="/actions s:04de1556" show="更多"/>');
  });

  it('列表行带状态标记且不给切换', () => {
    expect(sessionListLinks('s:04de1556', {
      referenceable: true,
      statusMark: '⚡ ',
    }))
      .toBe('<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="@s:04de1556 " show="引用"/>'
        + ' · <qqbot-cmd-input text="/status s:04de1556" show="⚡ 状态"/>'
        + ' · <qqbot-cmd-input text="/stop s:04de1556" show="停止"/>'
        + ' · <qqbot-cmd-input text="/sessions archive s:04de1556" show="归档"/>'
        + ' · <qqbot-cmd-input text="/actions s:04de1556" show="更多"/>');
  });

  it('新会话前台不给切换，后台给切换', () => {
    expect(sessionNewLinks('s:04de1556', { current: true }))
      .toBe('<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="/status s:04de1556" show="状态"/>'
        + ' · <qqbot-cmd-input text="/stop s:04de1556" show="停止"/>'
        + ' · <qqbot-cmd-input text="/sessions archive s:04de1556" show="归档"/>'
        + ' · <qqbot-cmd-input text="/actions s:04de1556" show="更多"/>');
    expect(sessionNewLinks('s:04de1556', { current: false }))
      .toBe('<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="/status s:04de1556" show="状态"/>'
        + ' · <qqbot-cmd-input text="/sessions resume s:04de1556" show="切换"/>'
        + ' · <qqbot-cmd-input text="/stop s:04de1556" show="停止"/>'
        + ' · <qqbot-cmd-input text="/sessions archive s:04de1556" show="归档"/>'
        + ' · <qqbot-cmd-input text="/actions s:04de1556" show="更多"/>');
  });

  it('没有会话时只剩状态入口', () => {
    expect(sessionReceiptLinks(undefined))
      .toBe('<qqbot-cmd-input text="/status" show="状态"/>');
  });

  it('整段装饰：来源头 + 正文 + 链接行（含停止与归档）', () => {
    expect(decorateSessionMessage('hello', 's:04de1556', '修登录', true))
      .toBe('> `s:04de1556` · 修登录\n\nhello\n\n'
        + '<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="/pull s:04de1556" show="回放"/>'
        + ' · <qqbot-cmd-input text="/status s:04de1556" show="状态"/>'
        + ' · <qqbot-cmd-input text="/tasks s:04de1556" show="任务"/>'
        + ' · <qqbot-cmd-input text="/diff s:04de1556" show="差异"/>'
        + ' · <qqbot-cmd-input text="/sessions resume s:04de1556" show="切换"/>'
        + ' · <qqbot-cmd-input text="/stop s:04de1556" show="停止"/>'
        + ' · <qqbot-cmd-input text="/sessions archive s:04de1556" show="归档"/>');
  });
});

describe('createSessionPresenter', () => {
  const view = (over: { current?: boolean; archivable?: boolean; referenceable?: boolean } = {}) => ({
    isCurrent: () => over.current ?? false,
    titleOf: async () => '修登录',
    canArchive: () => over.archivable ?? false,
    canReference: () => over.referenceable ?? false,
  });

  it('当前会话不加来源头，正文后给回复、回放、状态、任务、差异、切换、停止', async () => {
    expect(await createSessionPresenter(view({ current: true }))('s:04de1556', 'hello'))
      .toBe('hello\n\n'
        + '<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="/pull s:04de1556" show="回放"/>'
        + ' · <qqbot-cmd-input text="/status s:04de1556" show="状态"/>'
        + ' · <qqbot-cmd-input text="/tasks s:04de1556" show="任务"/>'
        + ' · <qqbot-cmd-input text="/diff s:04de1556" show="差异"/>'
        + ' · <qqbot-cmd-input text="/sessions resume s:04de1556" show="切换"/>'
        + ' · <qqbot-cmd-input text="/stop s:04de1556" show="停止"/>');
  });

  it('当前会话有引用与归档能力时尾部包含引用与归档入口', async () => {
    expect(await createSessionPresenter(view({ current: true, archivable: true, referenceable: true }))('s:04de1556', 'hello'))
      .toBe('hello\n\n'
        + '<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="@s:04de1556 " show="引用"/>'
        + ' · <qqbot-cmd-input text="/pull s:04de1556" show="回放"/>'
        + ' · <qqbot-cmd-input text="/status s:04de1556" show="状态"/>'
        + ' · <qqbot-cmd-input text="/tasks s:04de1556" show="任务"/>'
        + ' · <qqbot-cmd-input text="/diff s:04de1556" show="差异"/>'
        + ' · <qqbot-cmd-input text="/sessions resume s:04de1556" show="切换"/>'
        + ' · <qqbot-cmd-input text="/stop s:04de1556" show="停止"/>'
        + ' · <qqbot-cmd-input text="/sessions archive s:04de1556" show="归档"/>');
  });

  it('当前会话的消息发出后再切换会话，已有尾部入口仍指向原会话', async () => {
    let current = true;
    const present = createSessionPresenter({ ...view({ referenceable: true }), isCurrent: () => current });
    const sent = await present('s:04de1556', 'hello');
    current = false;
    expect(await present('s:04de1556', 'hello')).not.toBe(sent);
    expect(sent).toContain('/to s:04de1556 -- ');
    expect(sent).toContain('@s:04de1556 ');
    expect(sent).toContain('/sessions resume s:04de1556');
    expect(sent).not.toContain('> `s:04de1556`');
  });

  it('当前会话不带尾部动作时原样返回，正文为空白也不追加', async () => {
    const present = createSessionPresenter(view({ current: true }));
    expect(await present('s:04de1556', 'hello', false)).toBe('hello');
    expect(await present('s:04de1556', '   ')).toBe('   ');
  });

  it('非当前会话保持来源头与完整尾部动作（含回放），不带尾部动作时只留来源头', async () => {
    const present = createSessionPresenter(view({ referenceable: true }));
    expect(await present('s:04de1556', 'hello'))
      .toBe('> `s:04de1556` · 修登录\n\nhello\n\n'
        + '<qqbot-cmd-input text="/to s:04de1556 -- " show="回复"/>'
        + ' · <qqbot-cmd-input text="@s:04de1556 " show="引用"/>'
        + ' · <qqbot-cmd-input text="/pull s:04de1556" show="回放"/>'
        + ' · <qqbot-cmd-input text="/status s:04de1556" show="状态"/>'
        + ' · <qqbot-cmd-input text="/tasks s:04de1556" show="任务"/>'
        + ' · <qqbot-cmd-input text="/diff s:04de1556" show="差异"/>'
        + ' · <qqbot-cmd-input text="/sessions resume s:04de1556" show="切换"/>'
        + ' · <qqbot-cmd-input text="/stop s:04de1556" show="停止"/>');
    expect(await present('s:04de1556', 'hello', false)).toBe('> `s:04de1556` · 修登录\n\nhello');
  });
});

describe('排队 / 插话 / 取消回执', () => {
  it('排队回执一律带目标标签，有改写能力时空行后给可点的插话与取消入口', () => {
    expect(queuedPromptReceipt('s:04de1556', undefined, 'm-1', true))
      .toBe('✅ 正在排队 · `s:04de1556`\n\n'
        + '<qqbot-cmd-input text="/steer s:04de1556 m-1" show="插话"/>'
        + ' · <qqbot-cmd-input text="/unqueue s:04de1556 m-1" show="取消"/>');
  });

  it('排队回执带标题与短 id 署名', () => {
    expect(queuedPromptReceipt('s:04de1556', '修登录', 'm-1', false))
      .toBe('✅ 正在排队 · 「修登录」 · `s:04de1556`');
  });

  it('没有排队改写能力时不带链接，仍带目标标签，也不解释部署差异', () => {
    expect(queuedPromptReceipt('s:04de1556', undefined, 'm-1', false))
      .toBe('✅ 正在排队 · `s:04de1556`');
  });

  it('插话回执：无论哪个会话都带目标标签与快捷入口', () => {
    const links = sessionReceiptLinks('s:04de1556');
    expect(steeredPromptReceipt('s:04de1556', undefined))
      .toBe(`✅ 已插话 · \`s:04de1556\`\n\n${links}`);
    expect(steeredPromptReceipt('s:04de1556', '修登录'))
      .toBe(`✅ 已插话 · 「修登录」 · \`s:04de1556\`\n\n${links}`);
    expect(steeredPromptReceipt('s:04de1556', '修登录', true)).toContain('show="更多"');
    expect(steeredPromptReceipt('s:04de1556', '修登录', true)).toContain('show="引用"');
    expect(steeredPromptReceipt('s:04de1556', '修登录', true)).toContain('show="归档"');
  });

  it('取消回执：无论哪个会话都带目标标签与快捷入口', () => {
    const links = sessionReceiptLinks('s:04de1556');
    expect(unqueuedPromptReceipt('s:04de1556', undefined))
      .toBe(`✅ 已取消排队 · \`s:04de1556\`\n\n${links}`);
    expect(unqueuedPromptReceipt('s:04de1556', '修登录'))
      .toBe(`✅ 已取消排队 · 「修登录」 · \`s:04de1556\`\n\n${links}`);
    expect(unqueuedPromptReceipt('s:04de1556', '修登录', true)).toContain('show="更多"');
    expect(unqueuedPromptReceipt('s:04de1556', '修登录', true)).toContain('show="引用"');
    expect(unqueuedPromptReceipt('s:04de1556', '修登录', true)).toContain('show="归档"');
  });

  it('两个入口都带消息 id：点哪条只改哪条', () => {
    expect(sessionSteerLink('s:04de1556', 'm-9', '插话'))
      .toBe('<qqbot-cmd-input text="/steer s:04de1556 m-9" show="插话"/>');
    expect(sessionUnqueueLink('s:04de1556', 'm-9', '取消'))
      .toBe('<qqbot-cmd-input text="/unqueue s:04de1556 m-9" show="取消"/>');
  });
});

describe('sessionTargetLabel', () => {
  it('标题 + 短 id 一起给：认得出会话，也对得上列表', () => {
    expect(sessionTargetLabel('s:04de1556', '修登录'))
      .toBe('「修登录」 · `s:04de1556`');
  });

  it('没有标题时只给 id，不补「未命名会话」这种噪音', () => {
    expect(sessionTargetLabel('s:04de1556', undefined)).toBe('`s:04de1556`');
    expect(sessionTargetLabel('s:04de1556', '   ')).toBe('`s:04de1556`');
  });

  it('标题净化并截断，不破坏行内代码与引号', () => {
    expect(sessionTargetLabel('s:04de1556', '修 `登录`\n第二行')).toBe('「修 登录 第二行」 · `s:04de1556`');
    expect(sessionTargetLabel('s:04de1556', '一'.repeat(40)).endsWith('…」 · `s:04de1556`')).toBe(true);
  });
});

describe('sessionTitleOf', () => {
  function recordWithEvents(read: () => Promise<readonly SessionEvent[]>) {
    return { agent: { readEvents: read } };
  }

  it('取最新一条 session/title', async () => {
    const record = recordWithEvents(async () => [
      { kind: 'session-title', title: '旧标题' },
      { kind: 'assistant-message', content: [] },
      { kind: 'session-title', title: '修登录' },
    ]);
    expect(await sessionTitleOf(record)).toBe('修登录');
  });

  it('每次读取事件流，新追加的标题会被看到', async () => {
    const events: SessionEvent[] = [
      { kind: 'session-title', title: '旧标题' },
    ];
    const record = recordWithEvents(async () => events);
    expect(await sessionTitleOf(record)).toBe('旧标题');

    events.push({ kind: 'session-title', title: '新标题' });
    expect(await sessionTitleOf(record)).toBe('新标题');
  });

  it('空白标题不覆盖已有标题', async () => {
    const record = recordWithEvents(async () => [
      { kind: 'session-title', title: '旧标题' },
      { kind: 'session-title', title: '   ' },
    ]);
    expect(await sessionTitleOf(record)).toBe('旧标题');
  });

  it('没有标题事件时返回 undefined', async () => {
    const record = recordWithEvents(async () => [{ kind: 'other' }]);
    expect(await sessionTitleOf(record)).toBeUndefined();
  });

  it('事件读取失败不影响出站', async () => {
    const record = recordWithEvents(async () => { throw new Error('boom'); });
    expect(await sessionTitleOf(record)).toBeUndefined();
  });
});
