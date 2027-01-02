/** /actions：按用途列出目标会话的操作；manager 用替身，只看入口与文案。 */
import { describe, it, expect, vi } from 'vitest';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import type { SessionManager, SessionRecord } from '../../../src/features/session/index.ts';
import type { Logger } from '../../../src/types.ts';
import { actionsCommand } from '../../../src/features/commands/actions.ts';
import { commandLink } from '../../../src/features/format/inline.ts';
import {
  sessionArchiveLink,
  sessionDiffLink,
  sessionPullLink,
  sessionReferenceLink,
  sessionReplyLink,
  sessionResumeLink,
  sessionStatusLink,
  sessionStopLink,
  sessionTasksLink,
} from '../../../src/features/session-source.ts';

const CURRENT = 's:9d2c4410';
const OTHER = 's:04de1556';
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const sendText = async () => {};

interface Options {
  current?: SessionRecord;
  other?: SessionRecord;
  titles?: Record<string, string>;
  referenceable?: boolean;
  presets?: boolean;
  openError?: Error;
}

function record(sessionId: string): SessionRecord {
  return { sessionId, agent: { readEvents: async () => [] } } as unknown as SessionRecord;
}

function makeManager(options: Options = {}) {
  const current = options.current;
  const other = options.other;
  const manager = {
    getSessionRecord: vi.fn((sessionId?: string) => {
      if (sessionId === undefined) return current;
      if (sessionId === current?.sessionId) return current;
      if (sessionId === other?.sessionId) return other;
      return undefined;
    }),
    sessionTitle: vi.fn(async (sessionId: string) => options.titles?.[sessionId]),
    sessionReferencesAvailable: vi.fn(() => options.referenceable ?? true),
    presetsAvailable: vi.fn(() => options.presets ?? true),
    openSessionTarget: vi.fn(async (raw: string) => {
      if (options.openError !== undefined) throw options.openError;
      if (raw.includes('04de1556') && other !== undefined) {
        return { ok: true as const, target: { sessionId: OTHER }, record: other };
      }
      return { ok: false as const, stage: 'resolve' as const, error: `不认识这个会话: ${raw}` };
    }),
  };
  return manager;
}

async function run(raw: string, options: Options = {}): Promise<string> {
  const manager = makeManager(options);
  const command = actionsCommand({ manager: manager as unknown as SessionManager, logger, sendText } as never);
  const ctx: CommandContext = { name: 'actions', raw, text: raw };
  const result = await command.handler(ctx);
  if (typeof result !== 'string') throw new Error('expected text result');
  return result;
}

function expectedCurrent(): string {
  return [
    '### 🗂 会话操作（13 个）',
    '',
    '**会话**: 「修登录」 · `s:9d2c4410`',
    `**消息**: ${[sessionReplyLink(CURRENT), sessionReferenceLink(CURRENT)].join(' · ')}`,
    `**查看**: ${[
      sessionPullLink(CURRENT),
      sessionStatusLink(CURRENT),
      sessionTasksLink(CURRENT),
      sessionDiffLink(CURRENT),
    ].join(' · ')}`,
    `**配置**: ${[
      commandLink(`/model ${CURRENT}`, '模型'),
      commandLink(`/reasoning ${CURRENT}`, '思考'),
      commandLink(`/permission ${CURRENT}`, '权限'),
      commandLink(`/preset ${CURRENT}`, '预设'),
    ].join(' · ')}`,
    `**会话**: ${[
      sessionResumeLink(CURRENT),
      sessionStopLink(CURRENT),
      sessionArchiveLink(CURRENT),
    ].join(' · ')}`,
  ].join('\n');
}

describe('/actions 命令', () => {
  it('按用途列出当前会话的全部操作', async () => {
    const out = await run('', {
      current: record(CURRENT),
      titles: { [CURRENT]: '修登录' },
    });
    expect(out).toBe(expectedCurrent());
    expect(out).toContain(`text="/to ${CURRENT} -- "`);
    expect(out).toContain(`text="/sessions resume ${CURRENT}"`);
  });

  it('指定会话时所有入口都指向该会话', async () => {
    const out = await run('s:04de1556', {
      other: record(OTHER),
      titles: { [OTHER]: '另一个会话' },
    });
    expect(out).toContain('### 🗂 会话操作（13 个）');
    expect(out).toContain('**会话**: 「另一个会话」 · `s:04de1556`');
    expect(out).toContain(sessionReplyLink(OTHER));
    expect(out).toContain(sessionStatusLink(OTHER));
    expect(out).toContain(commandLink(`/reasoning ${OTHER}`, '思考'));
    expect(out).toContain(sessionArchiveLink(OTHER));
    expect(out).not.toContain(CURRENT);
  });

  it('没有引用能力时不列引用入口，没有 preset 能力时不列预设入口', async () => {
    const out = await run('', {
      current: record(CURRENT),
      referenceable: false,
      presets: false,
    });
    expect(out).toContain('### 🗂 会话操作（11 个）');
    expect(out).not.toContain(sessionReferenceLink(CURRENT));
    expect(out).not.toContain(commandLink(`/preset ${CURRENT}`, '预设'));
    expect(out).toContain('**配置**');
  });

  it('目标是新会话时只列不需要会话 id 的入口', async () => {
    const out = await run('');
    expect(out).toBe([
      '### 🗂 会话操作（7 个）',
      '',
      '**会话**: 新会话',
      `**查看**: ${[
        commandLink('/status', '状态'),
        commandLink('/tasks', '任务'),
        commandLink('/diff', '差异'),
      ].join(' · ')}`,
      `**配置**: ${[
        commandLink('/model', '模型'),
        commandLink('/reasoning', '思考'),
        commandLink('/permission', '权限'),
        commandLink('/preset', '预设'),
      ].join(' · ')}`,
    ].join('\n'));
    expect(out).not.toContain('s:9d2c4410');
  });

  it('目标会话不存在时回传原因，不退回当前会话', async () => {
    const out = await run('s:deadbeef', { current: record(CURRENT) });
    expect(out).toBe('⚠️ 不认识这个会话: s:deadbeef');
    expect(out).not.toContain('会话操作');
  });

  it('接回目标失败时如实说明读取失败', async () => {
    const out = await run('s:04de1556', { openError: new Error('宿主未响应') });
    expect(out).toBe('❌ 读取会话操作失败: 宿主未响应');
  });

  it('拒绝多余参数并给出用法入口', async () => {
    const out = await run('s:9d2c4410 s:04de1556');
    expect(out).toContain('⚠️ 只能看一个会话');
    expect(out).toContain('/help actions');
  });

  it('取不到标题时仍以短 id 标识会话', async () => {
    const out = await run('', { current: record(CURRENT) });
    expect(out).toContain('**会话**: `s:9d2c4410`');
  });
});
