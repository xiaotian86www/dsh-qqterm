/**
 * 发送端口：一段话从「说什么」到「用户看到没有」的完整承诺。
 *
 * 直接打 createOutbound（真实 content + delivery + channel + outbox），只把 bot 换成
 * 记录器：分片、署名、降级、入队都是端口的职责，单测某一层看不出它们怎么合起来。
 */
import { describe, expect, it, vi } from 'vitest';
import { createOutbound, NO_TTL, type Outbound, type QQBotSender } from '../../src/transport/send.ts';
import { Outbox } from '../../src/transport/outbox.ts';
import type { Logger, ReplyTarget } from '../../src/types.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
/** 平台错误：按 SDK 的字段形状给 bizCode，分类器认得 */
function apiError(bizCode: number): Error {
  return Object.assign(new Error(`biz ${bizCode}`), { bizCode });
}

function netError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** 可编排的 bot：script 里排好每次调用要抛的错，用光之后一律成功 */
function makeBot(script: Array<Error | undefined> = []): {
  bot: QQBotSender;
  calls: Array<{ body: string; keyboard?: unknown }>;
} {
  const calls: Array<{ body: string; keyboard?: unknown }> = [];
  const sendMarkdown = vi.fn(async (_target: ReplyTarget, body: string, opts?: { keyboard?: unknown }) => {
    const next = script.shift();
    if (next !== undefined) throw next;
    calls.push(opts?.keyboard === undefined ? { body } : { body, keyboard: opts.keyboard });
    return { id: `m${calls.length}` };
  });
  return { bot: { sendMarkdown }, calls };
}

function view(current = true): { isCurrent: (id: string) => boolean; titleOf: () => string; canArchive: () => boolean } {
  return { isCurrent: () => current, titleOf: () => '标题', canArchive: () => true };
}

function makeOutbound(script: Array<Error | undefined> = [], current = true, limit = 20) {
  const { bot, calls } = makeBot(script);
  const outbox = new Outbox({ logger });
  const sender = createOutbound({ bot, peer: 'u1', limit, logger, sessions: view(current), outbox });
  return { sender, calls, outbox };
}

const KEYBOARD = { content: { rows: [] } } as never;

/** sendText 的参数元组：正文 + 有效期（NO_TTL 表示不过期）+ 会话 */
function asText(text: string, session?: string): [string, number, string?] {
  return session === undefined ? [text, NO_TTL] : [text, NO_TTL, session];
}

/** sendCard 的参数元组：正文 + 键盘 + 有效期（NO_TTL 表示不过期）+ 会话 + 兜底正文 */
function asCard(
  text: string,
  extra: { fallback?: string; session?: string } = {},
): [string, Parameters<Outbound['sendCard']>[1], number, string?, string?] {
  return [text, KEYBOARD, NO_TTL, extra.session, extra.fallback];
}

describe('sendText：可切分的正文', () => {
  it('按上限分片逐条发，拼回原文', async () => {
    const { sender, calls } = makeOutbound();
    const text = ['第一行内容比较长一些', '第二行内容比较长一些', '第三行内容比较长一些'].join('\n');

    const fate = await sender.sendText(...asText(text));

    expect(fate).toEqual({ state: 'delivered' });
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every(call => call.body.length <= 20)).toBe(true);
    // 切分点吃掉换行，只校验内容没被截断
    const joined = calls.map(call => call.body).join('');
    expect(joined).toContain('第一行内容');
    expect(joined).toContain('第三行内容');
    expect(calls.every(call => call.keyboard === undefined)).toBe(true);
  });

  it('空正文不发', async () => {
    const { sender, calls } = makeOutbound();
    const fate = await sender.sendText(...asText(''));
    expect(fate).toEqual({ state: 'delivered' });
    expect(calls).toHaveLength(0);
  });

  it('网络类失败重试一次后成功', async () => {
    const { sender, calls } = makeOutbound([netError('ETIMEDOUT')]);
    const fate = await sender.sendText(...asText('hello'));
    expect(fate).toEqual({ state: 'delivered' });
    expect(calls).toHaveLength(1);
  });

  it('命令回复里的超限标签在切分前规整，不交给平台拒', async () => {
    const { sender, calls } = makeOutbound([], true, 4000);
    const tag = '<qqbot-cmd-input text="/get ' + 'b'.repeat(120) + '" show="文件"/>';
    await sender.sendText(...asText('下载 ' + tag));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).not.toContain('qqbot-cmd-input');
    expect(calls[0]?.body).toContain('`/get ');
  });

  it('命令回复里的围栏语言原样保留', async () => {
    const { sender, calls } = makeOutbound([], true, 4000);
    await sender.sendText(...asText('📝 app.ts\n\n```diff\n-a\n+b\n```\n\n```patch\n-x\n+y\n```'));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toContain('```diff');
    expect(calls[0]?.body).toContain('```patch');
    expect(calls[0]?.body).not.toContain('```text');
    expect(calls[0]?.body).toContain('+b');
  });

  it('内容类失败不重试：发一条事实提示，结局是未送达', async () => {
    const { sender, calls } = makeOutbound([apiError(40054007)]);
    const fate = await sender.sendText(...asText('hello'));
    expect(fate).toEqual({ state: 'undelivered', reason: 'oversize' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toBe('❌ 上一条消息超过长度上限，未送达。');
  });
});

describe('session：署名与补发', () => {
  it('当前会话不加署名', async () => {
    const { sender, calls } = makeOutbound([], true);
    await sender.sendText(...asText('正文', 'sess-1'));
    expect(calls[0]?.body).toBe('正文');
  });

  it('非当前会话加来源头与回复入口', async () => {
    const { sender, calls } = makeOutbound([], false);
    await sender.sendText(...asText('正文', 'abcd1234-xyz'));
    const text = calls.map(call => call.body).join('');
    expect(text).toContain('> `#abcd1234` · 标题');
    expect(text).toContain('/to #abcd1234');
    expect(text).toContain('正文');
  });

  it('非当前会话超长：每条都留正文，末条不会只剩链接行', async () => {
    // 正文顶到上限时，尾部链接行不能单独切成一条只有 <qqbot-cmd-input> 的消息
    const { sender, calls } = makeOutbound([], false, 400);
    await sender.sendText(...asText('a'.repeat(800), 'abcd1234-xyz'));

    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every(call => call.body.length <= 400)).toBe(true);
    expect(calls[0]?.body.startsWith('> `#abcd1234`')).toBe(true);
    expect(calls[calls.length - 1]?.body).toContain('show="切换"');
    for (const call of calls) {
      expect(call.body.replace(/<qqbot-cmd-input[^>]*\/>/g, '').trim()).not.toBe('');
    }
  });

  it('分片后仍被判超长：记日志并换提示语，不再折半重切', async () => {
    const { sender, calls } = makeOutbound([apiError(40054007)], true, 400);
    const text = 'A'.repeat(800);

    const fate = await sender.sendText(...asText(text, 'sess-1'));

    // 第一片被拒后换成提示语：这是拆分漏了限制的证据，不是靠对半切能解决的。
    // 切分假设已失效，剩余分片不再发（否则尾巴会单独甩出去）
    expect(fate).toEqual({ state: 'undelivered', reason: 'oversize' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toBe('❌ 上一条消息超过长度上限，未送达。');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('piece 400 chars, capacity 400'));
    // 800 字按 400 切成两片，第一片被拒，还有一片没发
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('remaining 1 piece(s)'));
  });

  it('整条按上限放得下仍被拒：换成提示语，不把正文对半切开', async () => {
    const { sender, calls } = makeOutbound([apiError(40054007)], true, 4000);
    const fate = await sender.sendText(...asText('A'.repeat(150), 'sess-1'));
    expect(fate).toEqual({ state: 'undelivered', reason: 'oversize' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toBe('❌ 上一条消息超过长度上限，未送达。');
  });

  it('超限标签在切分前就退成可复制原文，不进平台', async () => {
    const { sender, calls } = makeOutbound([], true, 4000);
    const tag = '<qqbot-cmd-input text="/get ' + 'a'.repeat(120) + '" show="文件"/>';
    await sender.sendText(...asText('下载 ' + tag, 'sess-1'));

    // 平台属性上限由 chunker.ts 的 fitInlineTags 在切分前处理：发送路径不依赖平台拒绝后再改
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toContain('下载');
    expect(calls[0]?.body).not.toContain('qqbot-cmd-input');
    expect(calls[0]?.body).toContain('`/get ');
  });

  it('两次网络失败：整条入队，恢复后按序补发', async () => {
    const { sender, calls, outbox } = makeOutbound([netError('ECONNRESET'), netError('ECONNRESET')]);
    const text = ['第一段内容', '第二段内容', '第三段内容'].join('\n');

    const fate = await sender.sendText(...asText(text, 'sess-1'));

    expect(fate).toEqual({ state: 'queued' });
    expect(calls).toHaveLength(0);
    expect(outbox.pendingCount('sess-1')).toBe(1);
    // 一条消息就是一个队列项：恢复后一次补完，不会剩下半截
    expect(outbox.pendingCount()).toBe(1);

    await sender.flush();

    expect(calls.map(call => call.body).join('')).toBe(text);
    expect(outbox.pendingCount('sess-1')).toBe(0);
  });

  it('中途断网：已送达的分片不重发，恢复后从断点续发', async () => {
    const { sender, calls, outbox } = makeOutbound(
      [undefined, undefined, netError('ECONNRESET'), netError('ECONNRESET')],
      true,
      12,
    );
    const text = ['第一段内容很长', '第二段内容很长', '第三段内容很长'].join('\n');

    const fate = await sender.sendText(...asText(text, 'sess-1'));

    expect(fate).toEqual({ state: 'queued' });
    expect(calls).toHaveLength(2);
    const before = calls.map(call => call.body);
    expect(outbox.pendingCount('sess-1')).toBe(1);

    await sender.flush();

    // 前两片没重发，只补第三片
    expect(calls.slice(0, 2).map(call => call.body)).toEqual(before);
    expect(calls).toHaveLength(3);
    expect(calls.map(call => call.body).join('')).toContain('第三段内容很长');
    expect(outbox.pendingCount()).toBe(0);
  });

  it('补发时才被判超长：丢掉这条并告诉用户', async () => {
    const { sender, calls, outbox } = makeOutbound([
      netError('ECONNRESET'),
      netError('ECONNRESET'),
      apiError(40054007),
    ]);
    // 单条放得下：入队后补发时平台才说超长
    const fate = await sender.sendText(...asText('A'.repeat(10), 'sess-1'));
    expect(fate).toEqual({ state: 'queued' });

    await sender.flush();

    expect(calls.map(call => call.body)).toEqual(['❌ 上一条消息超过长度上限，未送达。']);
    expect(outbox.pendingCount()).toBe(0);
  });

  it('ttlMs 为 -1 表示不过期：网络失败后照常入队补发', async () => {
    const { sender, calls, outbox } = makeOutbound([netError('ECONNRESET'), netError('ECONNRESET')]);
    const fate = await sender.sendText('正文', NO_TTL, 'sess-1');
    expect(fate).toEqual({ state: 'queued' });
    expect(outbox.pendingCount('sess-1')).toBe(1);

    await sender.flush();

    expect(calls.map(call => call.body)).toEqual(['正文']);
    expect(outbox.pendingCount('sess-1')).toBe(0);
  });

  it('没有会话归属的正文进统一队列，恢复后补发', async () => {
    const { sender, calls, outbox } = makeOutbound([netError('ECONNRESET'), netError('ECONNRESET')]);
    const fate = await sender.sendText(...asText('正文'));
    expect(fate).toEqual({ state: 'queued' });
    expect(outbox.pendingCount('')).toBe(1);

    await sender.flush();

    expect(calls.map(call => call.body)).toEqual(['正文']);
    expect(outbox.pendingCount()).toBe(0);
  });

  it('drop 丢弃积压', async () => {
    const { sender, outbox } = makeOutbound([netError('ECONNRESET'), netError('ECONNRESET')]);
    await sender.sendText(...asText('正文', 'sess-1'));
    expect(outbox.pendingCount()).toBe(1);
    sender.drop();
    expect(outbox.pendingCount()).toBe(0);
  });

  it('风控拦截：只发一条替代文案，不重复', async () => {
    const { sender, calls } = makeOutbound([apiError(40034006)]);
    const fate = await sender.sendText(...asText('正文', 'sess-1'));
    expect(fate).toEqual({ state: 'undelivered', reason: 'blocked' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toBe('❌ 上一条消息被 QQ 拦截，未送达。');
  });

  it('空正文不发', async () => {
    const { sender, calls } = makeOutbound();
    await sender.sendText(...asText('', 'sess-1'));
    expect(calls).toHaveLength(0);
  });
});

describe('sendCard：交互', () => {
  it('带键盘发出', async () => {
    const { sender, calls } = makeOutbound();
    const fate = await sender.sendCard(...asCard('卡片正文', { fallback: '纯文本兜底' }));
    expect(fate).toEqual({ state: 'delivered' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toBe('卡片正文');
    expect(calls[0]?.keyboard).toBe(KEYBOARD);
  });

  it('键盘发送失败且给了兜底：改发纯文本并标记降级', async () => {
    const { sender, calls } = makeOutbound([apiError(40034006)]);
    const fate = await sender.sendCard(...asCard('卡片正文', { fallback: '纯文本兜底' }));
    expect(fate).toEqual({ state: 'delivered', degraded: 'keyboard' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toBe('纯文本兜底');
    expect(calls[0]?.keyboard).toBeUndefined();
  });

  it('键盘发送失败且没有兜底：结局是未送达，不另发提示', async () => {
    const { sender, calls } = makeOutbound([apiError(40034006)]);
    const fate = await sender.sendCard(...asCard('卡片正文'));
    expect(fate).toEqual({ state: 'undelivered', reason: 'blocked' });
    expect(calls).toHaveLength(0);
  });

  it('卡片超长：日志留下片长与容量，但不给用户发提示', async () => {
    const { sender, calls } = makeOutbound([apiError(40054007)], true, 20);
    const fate = await sender.sendCard(...asCard('卡片正文'.repeat(6)));
    expect(fate).toEqual({ state: 'undelivered', reason: 'oversize' });
    expect(calls).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('capacity 20'));
  });

  it('网络失败与正文一样入队，恢复后补发', async () => {
    const { sender, calls, outbox } = makeOutbound([netError('ECONNRESET'), netError('ECONNRESET')]);
    const fate = await sender.sendCard(...asCard('卡片正文', { session: 'sess-1' }));
    expect(fate).toEqual({ state: 'queued' });
    expect(outbox.pendingCount('sess-1')).toBe(1);

    await sender.flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toBe('卡片正文');
    expect(calls[0]?.keyboard).toBe(KEYBOARD);
  });

  it('非当前会话只加来源行，不带尾部动作行', async () => {
    const { sender, calls } = makeOutbound([], false);
    await sender.sendCard(...asCard('卡片正文', { session: 'abcd1234-xyz' }));
    expect(calls[0]?.body.startsWith('> `#abcd1234` · 标题\n\n卡片正文')).toBe(true);
    expect(calls[0]?.body).not.toContain('show="切换"');
    expect(calls[0]?.body).not.toContain('/to #abcd1234');
  });

  it('空卡片不发，直接算送达', async () => {
    const { sender, calls } = makeOutbound();

    const fate = await sender.sendCard(...asCard(''));

    expect(fate).toEqual({ state: 'delivered' });
    expect(calls).toHaveLength(0);
  });
});

describe('sendTask：与正文同一套失败策略（媒体 / ack / 面板共用）', () => {
  it('成功送达一次', async () => {
    const { sender } = makeOutbound();
    const task = vi.fn(async () => {});

    const fate = await sender.sendTask('sess-1', 'image', task);

    expect(fate).toEqual({ state: 'delivered' });
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('网络类失败重试一次后成功', async () => {
    const { sender } = makeOutbound();
    const task = vi.fn()
      .mockRejectedValueOnce(netError('ECONNRESET'))
      .mockResolvedValueOnce(undefined);

    const fate = await sender.sendTask('sess-1', 'image', task);

    expect(fate).toEqual({ state: 'delivered' });
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('内容类失败不重试，结局如实返回', async () => {
    const { sender, calls } = makeOutbound();
    const task = vi.fn(async () => { throw apiError(40034006); });

    const fate = await sender.sendTask('sess-1', 'image', task);

    expect(fate).toEqual({ state: 'undelivered', reason: 'blocked' });
    expect(task).toHaveBeenCalledTimes(1);
    // 端口不替发起方说失败：媒体失败的措辞归调用方（交付物 / 图片）
    expect(calls).toHaveLength(0);
  });

  it('两次网络失败：整项入队，恢复后补发', async () => {
    const { sender, outbox } = makeOutbound();
    const task = vi.fn()
      .mockRejectedValueOnce(netError('ECONNRESET'))
      .mockRejectedValueOnce(netError('ECONNRESET'))
      .mockResolvedValueOnce(undefined);

    const fate = await sender.sendTask('sess-1', 'image', task);

    expect(fate).toEqual({ state: 'queued' });
    expect(outbox.pendingCount('sess-1')).toBe(1);

    await sender.flush();

    expect(task).toHaveBeenCalledTimes(3);
    expect(outbox.pendingCount()).toBe(0);
  });

  it('补发时被判内容类失败：丢弃这一项并让调用方说清', async () => {
    const { sender, outbox } = makeOutbound();
    const task = vi.fn()
      .mockRejectedValueOnce(netError('ECONNRESET'))
      .mockRejectedValueOnce(netError('ECONNRESET'))
      .mockRejectedValueOnce(apiError(40034006));
    const onDrop = vi.fn();

    const fate = await sender.sendTask('sess-1', 'image', task, onDrop);
    expect(fate).toEqual({ state: 'queued' });

    await sender.flush();

    expect(onDrop).toHaveBeenCalledWith('blocked');
    expect(outbox.pendingCount()).toBe(0);
  });

});
