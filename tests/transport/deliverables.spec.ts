import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeliverablesDeliverer } from '../../src/transport/deliverables.ts';
import type { MediaSender } from '../../src/media/send-media.ts';
import type { DeliverablesSender } from '../../src/transport/deliverables.ts';
import type { SessionRecord } from '../../src/session/index.ts';
import type { QQTermConfig } from '../../src/config.ts';
import type { Logger } from '../../src/types.ts';

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function createSender(): DeliverablesSender {
  return {
    sendText: vi.fn().mockResolvedValue({ state: 'delivered' }),
    // 队列替身：执行任务，失败按内容类失败返回；真实分类在 send.spec 覆盖
    sendTask: vi.fn(async (_sessionId: string | undefined, _label: string, task: () => Promise<unknown>) => {
      try {
        await task();
        return { state: 'delivered' as const };
      } catch {
        return { state: 'undelivered' as const, reason: 'blocked' as const };
      }
    }),
  };
}

/** 从 sendText 的入参里取正文：端口只说「这句话」 */
function sentText(sender: DeliverablesSender): string {
  const call = (sender.sendText as ReturnType<typeof vi.fn>).mock.calls[0];
  return call?.[0] as string;
}

/** 媒体发送器替身：目标已在装配处绑定，这里只记「发了哪个文件」 */
function createMedia(): MediaSender {
  return {
    send: vi.fn(async (filePath: string) => (
      filePath.includes('gone')
        ? { outcome: 'missing' as const }
        : { outcome: 'sent' as const, size: 1, fileUuid: 'u1' }
    )),
  };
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
  it('存在的文件按扩展名分发发送', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qqterm-dlv-'));
    const png = join(dir, 'a.png');
    const md = join(dir, 'b.md');
    await writeFile(png, 'x');
    await writeFile(md, 'y');

    const media = createMedia();
    const sender = createSender();
    const deliverer = new DeliverablesDeliverer(sender, media, createConfig(), logger);

    await deliverer.deliver(createRecord(), [{ path: png }, { path: md, description: '文档' }]);

    expect(media.send).toHaveBeenCalledTimes(2);
    expect(media.send).toHaveBeenNthCalledWith(1, png);
    expect(media.send).toHaveBeenNthCalledWith(2, md);
    // 每个文件一项队列任务，挂在同一条会话时间线上
    expect(sender.sendTask).toHaveBeenCalledTimes(2);
    expect((sender.sendTask as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe('s');
    expect(sender.sendText).not.toHaveBeenCalled(); // 全部送达，无需降级提示
  });

  it('缺失文件降级为文字提示，不阻断其余文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qqterm-dlv-'));
    const ok = join(dir, 'ok.txt');
    await writeFile(ok, 'x');

    const media = createMedia();
    const sender = createSender();
    const deliverer = new DeliverablesDeliverer(sender, media, createConfig(), logger);

    await deliverer.deliver(createRecord(), [{ path: ok }, { path: join(dir, 'gone.txt') }]);

    expect(media.send).toHaveBeenCalledTimes(2); // 一个存在、一个缺失，缺失不抛错
    expect(sender.sendText).toHaveBeenCalledTimes(1);
    const text = sentText(sender);
    expect(text).toContain('未能直接发送');
    expect(text).toContain('gone.txt');
  });

  it('工作区外的文件照常发送（文件只发给唯一绑定用户）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qqterm-dlv-'));
    const outside = join(tmpdir(), `outside-${Date.now()}.txt`);
    await writeFile(outside, 'x');

    const media = createMedia();
    const sender = createSender();
    const deliverer = new DeliverablesDeliverer(sender, media, createConfig(), logger);

    await deliverer.deliver(createRecord(), [{ path: outside }]);

    expect(media.send).toHaveBeenCalledTimes(1);
  });

  it('maxFiles 截断单轮投递数量，超限文件进未送达提示', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qqterm-dlv-'));
    const files = await Promise.all(['a', 'b', 'c'].map(async (n) => {
      const p = join(dir, `${n}.txt`);
      await writeFile(p, n);
      return { path: p };
    }));

    const media = createMedia();
    const sender = createSender();
    const config = createConfig();
    (config as { sendFile: { maxFiles: number } }).sendFile.maxFiles = 2;
    const deliverer = new DeliverablesDeliverer(sender, media, config, logger);

    await deliverer.deliver(createRecord(), files);

    expect(media.send).toHaveBeenCalledTimes(2);
    const text = sentText(sender);
    expect(text).toContain('超出单轮投递上限');
    expect(text).toContain('c.txt');
  });

  it('未送达提示按会话发出：署名与入队交给发送端口', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-qqterm-dlv-'));
    const media = createMedia();
    const sender = createSender();
    const deliverer = new DeliverablesDeliverer(sender, media, createConfig(), logger);

    await deliverer.deliver(createRecord(), [{ path: join(dir, 'gone.txt') }]);

    const call = (sender.sendText as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call?.[2]).toBe('s'); // sessionId：署名由发送端口按当前会话决定
    expect(call?.[0]).toContain('gone.txt');
  });
});