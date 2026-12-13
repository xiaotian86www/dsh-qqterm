import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeliverablesDeliverer } from '../../src/transport/deliverables.ts';
import type { DeliverablesSender } from '../../src/transport/deliverables.ts';
import type { SendResult } from '../../src/transport/send.ts';
import type { SessionRecord } from '../../src/session/index.ts';
import type { QQTermConfig } from '../../src/config.ts';
import type { Logger } from '../../src/types.ts';

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function createSender(): DeliverablesSender {
  // 端口替身：文件是否存在由投递器先判；真实分类与队列在 send.spec 覆盖
  return {
    text: vi.fn(async (): Promise<SendResult> => ({ accepted: true, sent: true })),
    file: vi.fn(async (): Promise<SendResult> => ({ accepted: true, sent: true })),
  };
}

/** 从发送端口的入参里取正文：端口只说「这句话」 */
function sentTexts(sender: DeliverablesSender): string[] {
  return (sender.text as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string);
}

function createConfig(): QQTermConfig {
  return {
    sendFile: { sendPresentedFiles: true, maxFiles: 4 },
  } as unknown as QQTermConfig;
}

function createRecord(): SessionRecord {
  return { sessionKey: 'k', sessionId: 's', replyTarget: { scope: 'c2c', targetId: 'u' } } as unknown as SessionRecord;
}

describe('DeliverablesDeliverer', () => {
  it('存在的文件按路径交给发送端口', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qqterm-dlv-'));
    const png = join(dir, 'a.png');
    const md = join(dir, 'b.md');
    await writeFile(png, 'x');
    await writeFile(md, 'y');

    const sender = createSender();
    const deliverer = new DeliverablesDeliverer(sender, createConfig(), logger);

    await deliverer.deliver(createRecord(), [{ path: png }, { path: md, description: '文档' }]);

    expect(sender.file).toHaveBeenCalledTimes(2);
    expect((sender.file as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe('s');
    expect((sender.file as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toBe(png);
    expect((sender.file as ReturnType<typeof vi.fn>).mock.calls[1]?.[1]).toBe(md);
    expect(sentTexts(sender)).toHaveLength(0); // 全部送达，无需降级提示
  });

  it('缺失文件在交给端口前拦下，降级为文字提示，不阻断其余文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qqterm-dlv-'));
    const ok = join(dir, 'ok.txt');
    await writeFile(ok, 'x');

    const sender = createSender();
    const deliverer = new DeliverablesDeliverer(sender, createConfig(), logger);

    await deliverer.deliver(createRecord(), [{ path: ok }, { path: join(dir, 'gone.txt') }]);

    expect(sender.file).toHaveBeenCalledTimes(1);
    const texts = sentTexts(sender);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('未能直接发送');
    expect(texts[0]).toContain('gone.txt');
  });

  it('工作区外的文件照常发送（文件只发给唯一绑定用户）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qqterm-dlv-'));
    const outside = join(tmpdir(), `outside-${Date.now()}.txt`);
    await writeFile(outside, 'x');

    const sender = createSender();
    const deliverer = new DeliverablesDeliverer(sender, createConfig(), logger);

    await deliverer.deliver(createRecord(), [{ path: outside }]);

    expect(sender.file).toHaveBeenCalledTimes(1);
  });

  it('maxFiles 截断单轮投递数量，超限文件进未送达提示', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qqterm-dlv-'));
    const files = await Promise.all(['a', 'b', 'c'].map(async (n) => {
      const p = join(dir, `${n}.txt`);
      await writeFile(p, n);
      return { path: p };
    }));

    const sender = createSender();
    const config = createConfig();
    (config as { sendFile: { maxFiles: number } }).sendFile.maxFiles = 2;
    const deliverer = new DeliverablesDeliverer(sender, config, logger);

    await deliverer.deliver(createRecord(), files);

    expect(sender.file).toHaveBeenCalledTimes(2);
    const texts = sentTexts(sender);
    expect(texts[0]).toContain('超出单轮投递上限');
    expect(texts[0]).toContain('c.txt');
  });

  it('未送达提示按会话发出：署名与入队交给发送端口', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qqterm-dlv-'));
    const sender = createSender();
    const deliverer = new DeliverablesDeliverer(sender, createConfig(), logger);

    await deliverer.deliver(createRecord(), [{ path: join(dir, 'gone.txt') }]);

    const call = (sender.text as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call?.[0]).toBe('s'); // 会话归属：署名由发送端口按当前会话决定
    expect(sentTexts(sender)[0]).toContain('gone.txt');
  });
});
