import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  segmentMessageContent,
  splitMarkdownImages,
} from '../../src/features/outbound-images.ts';
import { OutboundImages } from '../../src/platform/outbound-images.ts';

const ref = { bytes: new Uint8Array([1, 2, 3]), mediaType: 'image/png' };

describe('segmentMessageContent', () => {
  it('跳过没有已解析图片的块', () => {
    const blocks = [
      { type: 'image', offloaded: true },
      { type: 'image' },
      { type: 'image', attachment: { attachmentId: 'a1' } },
    ];

    expect(segmentMessageContent(blocks)).toEqual([]);
  });

  it('按内容块顺序保留图片位置，相邻图片归一组', () => {
    const first = { bytes: new Uint8Array([1]) };
    const second = { bytes: new Uint8Array([2]) };
    const blocks = [
      { type: 'text', text: '第一段' },
      { type: 'image', image: first },
      { type: 'image', image: second },
      { type: 'text', text: '第二段' },
    ];

    expect(segmentMessageContent(blocks)).toEqual([
      { kind: 'text', text: '第一段' },
      { kind: 'image', refs: [first, second] },
      { kind: 'text', text: '第二段' },
    ]);
  });
});

describe('OutboundImages.send', () => {
  it('把图片字节发给 owner', async () => {
    const bot = { sendImage: vi.fn().mockResolvedValue({}) };
    const images = new OutboundImages(bot, 'user1');

    await images.send(ref.bytes);

    expect(bot.sendImage).toHaveBeenCalledWith(
      { scope: 'c2c', targetId: 'user1' },
      { buffer: Buffer.from([1, 2, 3]) },
    );
  });

  it('发送失败原样抛出，交给发送端口分类与重试', async () => {
    const bot = { sendImage: vi.fn().mockRejectedValue(new Error('boom')) };
    const images = new OutboundImages(bot, 'user1');

    await expect(images.send(ref.bytes)).rejects.toThrow('boom');
    expect(bot.sendImage).toHaveBeenCalledTimes(1);
  });
});

describe('splitMarkdownImages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqterm-md-img-'));
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(dir, 'sub', 'b.webp'), Buffer.from([1]));
  writeFileSync(join(dir, 'notes.md'), 'x');

  it('把存在的本地图片拆成图片段，正文只留文字', () => {
    const text = '图与数据\n\n![原始价格路径](<a.png>)\n\n后面还有话';

    expect(splitMarkdownImages(text, dir)).toEqual([
      { kind: 'text', text: '图与数据\n\n' },
      { kind: 'image-file', paths: [join(dir, 'a.png')] },
      { kind: 'text', text: '\n\n后面还有话' },
    ]);
  });

  it.runIf(process.platform === 'win32')('Windows 盘符前多出的分隔符仍识别为本地图片', () => {
    const drivePath = join(dir, 'a.png').replace(/\\/g, '/');
    expect(splitMarkdownImages(`前 ![a](</${drivePath}>) 后`, dir)).toEqual([
      { kind: 'text', text: '前 ' },
      { kind: 'image-file', paths: [drivePath] },
      { kind: 'text', text: ' 后' },
    ]);
  });

  it('相邻图片归一组', () => {
    const text = '![a](a.png)\n![b](sub/b.webp)';

    expect(splitMarkdownImages(text, dir)).toEqual([
      { kind: 'image-file', paths: [join(dir, 'a.png'), join(dir, 'sub', 'b.webp')] },
    ]);
  });

  it('不存在的文件与非图片扩展名保持原文', () => {
    const text = '![缺失](missing.png) 与 ![文档](notes.md)';

    expect(splitMarkdownImages(text, dir)).toEqual([{ kind: 'text', text }]);
  });

  it('没有图片时原样返回一段文本', () => {
    expect(splitMarkdownImages('纯文本', dir)).toEqual([{ kind: 'text', text: '纯文本' }]);
  });
});
