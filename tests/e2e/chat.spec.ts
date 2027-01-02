/**
 * 端到端（进程内）：QQ 入站 → SessionManager → agent.followup → session/event →
 * 出站路由 → QQ 发送。
 *
 * 这条链路没有单测覆盖（单测都停在本模块边界）。这里走真实的 SessionManager、
 * 出站路由、分片与非当前会话装饰，只把 QQ 网关与模型换成替身：真网关（WebSocket +
 * 被动回复凭证）与真模型调用不能自动化。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { TEXT_CHUNK_LIMIT } from '../../src/platform/platform-port.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 插件数据目录（隔离会话偏好写盘） */
const env = vi.hoisted(() => ({ home: '' }));

const { SessionManager } = await import('../../src/features/session/session-manager.ts');
const { createHostAdapter } = await import('../../src/host/adapter.ts');
const { createSessionInbound } = await import('../../src/features/session/inbound.ts');
const { createCommandRegistry } = await import('../../src/features/commands/availability.ts');
const { toInboundMessage } = await import('../../src/platform/inbound-adapter.ts');
const { createOutboundRouter, sessionViewOf } = await import('../../src/features/outbound.ts');
const { createOutbound } = await import('../../src/transport/send.ts');
const { createPlatformPort, classifyDeliveryError } = await import('../../src/platform/platform-port.ts');
const { sessionLinkRow, createSessionPresenter } = await import('../../src/features/session-source.ts');
const { createHostFixture, fakeAgent, OWNER } = await import('../fixtures/host.ts');
const { SessionPrefsStore } = await import('../../src/persistence/session-prefs-store.ts');
const { fakeQQBot } = await import('../fixtures/qq.ts');

type Host = ReturnType<typeof createHostFixture>;
type Manager = InstanceType<typeof SessionManager>;
type Bot = ReturnType<typeof fakeQQBot>;
type Agent = ReturnType<typeof fakeAgent>;
type RawEvent = Parameters<ReturnType<typeof createOutboundRouter>['routeSessionEvent']>[1];

const shortSessionId = (id: string): string => `s:${id.replace(/^session-/, '').slice(0, 8).toLowerCase()}`;

/** 宿主原始 agent（测试只通过它注入事件、检查原始发送记录） */
function rawAgent(host: Host, sessionId: string): Agent {
  const agent = host.agents.list().find((item) => shortSessionId(item.id) === sessionId);
  if (agent === undefined) throw new Error(`no raw agent for ${sessionId}`);
  return agent;
}

/** 让出站发送链（fire-and-forget 的 Promise 链）跑完 */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
}

/** 组装与 gateway/bootstrap.ts 相同的出站注册：global 监听所有已获取会话 */
function setup(): { host: Host; bot: Bot; manager: Manager } {
  const host = createHostFixture({ home: env.home });
  const bot = fakeQQBot();
  const hostPort = createHostAdapter(host.ctx, host.logger);
  const prefs = new SessionPrefsStore({ path: `${env.home}/model-prefs.json` });
  const manager = new SessionManager(hostPort, host.config, host.logger, prefs, `${env.home}/workspace`);
  const sender = createOutbound(host.logger);
  sender.wire({
    chat: createPlatformPort(bot, { owner: host.config.access.owner }),
    classify: classifyDeliveryError,
    sendFile: async () => 'sent',
    sendImage: async () => {},
  });
  const present = createSessionPresenter(sessionViewOf(manager));
  const outbound = createOutboundRouter(manager, sender.port, host.config, host.logger, present);
  outbound.install(hostPort);
  return { host, bot, manager };
}

/** 模拟 SDK 中间件链处理完之后交给插件的那条消息 */
async function inbound(host: Host, manager: Manager, bot: Bot, text: string): Promise<void> {
  const mCtx = {
    bot,
    message: {
      senderId: OWNER,
      content: text,
      messageId: `msg-${text.length}`,
      timestamp: '0',
      rawEventType: 'C2C_MESSAGE_CREATE',
    },
    state: {},
  } as unknown as Parameters<typeof toInboundMessage>[0];
  const sendText = async (body: string): Promise<void> => {
    await bot.sendMarkdown({ scope: 'c2c', targetId: OWNER } as never, body);
  };
  const port = createSessionInbound({ manager, logger: host.logger, sendText, commands: createCommandRegistry([]), maxQueue: 20 });
  await port.message(toInboundMessage(mCtx));
}

/** 宿主 assistant/message 事件（正文是一个 text 内容块） */
function assistant(text: string): RawEvent {
  return { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } };
}

/** 正常结束的一轮 */
const TURN_END: RawEvent = { type: 'turn/end', data: { reason: { kind: 'stop' } } };

let home = '';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'qqterm-e2e-'));
  env.home = home;
});

afterEach(() => {
  // Windows 上刚创建的子目录偶尔被系统短暂占用（EPERM）；重试仍失败照常让门禁失败
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
describe('QQ 消息全链路', () => {
  it('入站消息进 agent，助手回复原样发回 QQ', async () => {
    const { host, bot, manager } = setup();

    await inbound(host, manager, bot, '你好');

    const record = manager.getSessionRecord();
    expect(record).toBeDefined();
    expect(manager.isCurrentSession(record!.sessionId)).toBe(true);
    // 原文留档（轮次失败后的「重发」靠它）
    expect(record!.lastPrompt).toBe('你好');

    const agent = rawAgent(host, record!.sessionId);
    expect(agent.followups).toHaveLength(1);
    const message = agent.followups[0] as {
      content: Array<{ type: string; text?: string }>;
      source?: { kind?: string };
    };
    // source.kind 必须是 user：宿主的人类消息能力都以它为触发条件
    expect(message.source?.kind).toBe('user');
    expect(message.content[0]?.text).toBe('你好');

    host.sessionEvent(agent, assistant('你好，我是助手'));
    host.sessionEvent(agent, TURN_END);
    await settle();

    expect(bot.texts()).toEqual([`你好，我是助手\n\n${sessionLinkRow(record!.sessionId, { pull: true, inspectable: true, archivable: true })}`]);
    // 发给说话的人，且当前会话不加来源头
    expect(bot.sent[0]!.target).toEqual({ scope: 'c2c', targetId: OWNER });
  });

  it('长回复按上限分片，内容不丢', async () => {
    const { host, bot, manager } = setup();
    await inbound(host, manager, bot, '讲个长故事');
    const agent = rawAgent(host, manager.getSessionRecord()!.sessionId);

    const limit = TEXT_CHUNK_LIMIT;
    const text = `${'A'.repeat(limit)}\n${'B'.repeat(1000)}`;
    host.sessionEvent(agent, assistant(text));
    host.sessionEvent(agent, TURN_END);
    await settle();

    const texts = bot.texts();
    expect(texts.length).toBeGreaterThan(1);
    for (const chunk of texts) expect(chunk.length).toBeLessThanOrEqual(limit);

    const joined = texts.join('');
    expect([...joined].filter(char => char === 'A')).toHaveLength(limit);
    expect([...joined].filter(char => char === 'B')).toHaveLength(1000);
  });

  it('当前会话消息带完整尾部入口，切到别的会话后原消息仍指向原会话', async () => {
    const { host, bot, manager } = setup();
    await inbound(host, manager, bot, '你好');
    const original = manager.getSessionRecord()!;
    const originalAgent = rawAgent(host, original.sessionId);

    host.sessionEvent(originalAgent, assistant('来自原当前会话'));
    host.sessionEvent(originalAgent, TURN_END);
    await settle();

    const originalText = `来自原当前会话\n\n${sessionLinkRow(original.sessionId, { pull: true, inspectable: true, archivable: true })}`;
    expect(bot.texts()).toEqual([originalText]);
    for (const command of ['/to s:', '/pull s:', '/sessions resume s:']) {
      expect(originalText).toContain(command);
    }

    const other = fakeAgent('session-abcdef123456');
    host.agents.add(other);
    expect((await manager.sendTo(shortSessionId(other.id), '在吗')).ok).toBe(true);
    expect((await manager.switchSession(shortSessionId(other.id))).ok).toBe(true);
    expect(manager.isCurrentSession(original.sessionId)).toBe(false);
    expect(manager.isCurrentSession(shortSessionId(other.id))).toBe(true);

    host.sessionEvent(other, assistant('来自新当前会话'));
    host.sessionEvent(other, TURN_END);
    await settle();

    const texts = bot.texts();
    expect(texts[0]).toBe(originalText);
    expect(texts[1]).toContain('来自新当前会话');
    expect(texts[1]).toContain('s:abcdef12');
    expect(texts[1]).not.toContain(original.sessionId);
    host.dispose();
  });

  it('非当前会话的回复带来源头与「回复 / 切换」链接', async () => {
    const { host, bot, manager } = setup();
    await inbound(host, manager, bot, '你好');

    // Web 端已经开着的会话：registry 里有 live agent，`/to` 借来一条记录
    const other = fakeAgent('session-abcdef123456');
    host.agents.add(other);
    other.pushEvent({ type: 'session/title', data: { title: '后台任务' } });

    const outcome = await manager.sendTo(shortSessionId(other.id), '在吗');
    expect(outcome.ok).toBe(true);
    expect(manager.isCurrentSession(shortSessionId(other.id))).toBe(false);

    host.sessionEvent(other, assistant('这条来自另一个会话'));
    host.sessionEvent(other, TURN_END);
    await settle();

    const [text] = bot.texts();
    expect(text).toBeDefined();
    expect(text!.split('\n')[0]).toBe('> `s:abcdef12` · 后台任务');
    expect(text).toContain('这条来自另一个会话');
    expect(text).toContain('/to s:abcdef12 -- ');
    expect(text).toContain('/sessions resume s:abcdef12');
  });

  it('sendMarkdown 偶发失败先重试一次：这一条不丢，下一条照常', async () => {
    const { host, bot, manager } = setup();
    await inbound(host, manager, bot, '你好');
    const record = manager.getSessionRecord()!;
    const agent = host.agents.list().find((item) => shortSessionId(item.id) === record.sessionId)!;

    bot.failNext(1);
    host.sessionEvent(agent, assistant('第一条重试后送达'));
    await settle();

    expect(bot.texts()).toEqual([`第一条重试后送达\n\n${sessionLinkRow(record.sessionId, { pull: true, inspectable: true, archivable: true })}`]);

    host.sessionEvent(agent, assistant('第二条正常'));
    host.sessionEvent(agent, TURN_END);
    await settle();

    expect(bot.texts()).toEqual([
      `第一条重试后送达\n\n${sessionLinkRow(record.sessionId, { pull: true, inspectable: true, archivable: true })}`,
      `第二条正常\n\n${sessionLinkRow(record.sessionId, { pull: true, inspectable: true, archivable: true })}`,
    ]);
    expect(manager.currentSessionId()).toBe(record.sessionId);
    host.dispose();
  });

  it('连续失败不中断会话：消息挂起等恢复，会话仍可继续', async () => {
    const { host, bot, manager } = setup();
    await inbound(host, manager, bot, '你好');
    const record = manager.getSessionRecord()!;
    const agent = host.agents.list().find((item) => shortSessionId(item.id) === record.sessionId)!;

    bot.failNext(10);
    host.sessionEvent(agent, assistant('这条会挂起'));
    await settle();

    // 两次都失败：不丢弃也不重放，进待投队列等网络恢复
    expect(bot.texts()).toEqual([]);
    expect(manager.currentSessionId()).toBe(record.sessionId);
    host.dispose();
  });
});
