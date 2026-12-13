import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEventImagePreparer } from '../../src/gateway/image-source.ts';
import type { Logger } from '../../src/types.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

const messageEvent = (content: unknown[]) => ({
  type: 'assistant/message',
  data: { message: { content } },
});

describe('createEventImagePreparer', () => {
  it('优先从宿主文件路径读成字节', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqterm-image-src-'));
    const path = join(dir, 'a.png');
    writeFileSync(path, Buffer.from([1, 2, 3]));
    const attachments = {
      imageHostPath: vi.fn(() => path),
      readImage: vi.fn(),
    };
    const prepare = createEventImagePreparer(attachments, createLogger());
    const event = messageEvent([
      { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', width: 10 } },
    ]);

    const prepared = await prepare(event);

    const block = (prepared.data.message as { content: Array<{ image?: { mediaType: string; bytes: Uint8Array } }> }).content[0];
    expect(block?.image?.mediaType).toBe('image/png');
    expect(Array.from(block?.image?.bytes ?? [])).toEqual([1, 2, 3]);
    expect(attachments.readImage).not.toHaveBeenCalled();
  });

  it('路径读不到时退回附件字节', async () => {
    const attachments = {
      imageHostPath: () => join(tmpdir(), 'qqterm-missing.png'),
      readImage: vi.fn().mockResolvedValue({ data: new Uint8Array([4, 5]) }),
    };
    const prepare = createEventImagePreparer(attachments, createLogger());
    const event = messageEvent([
      { type: 'image', attachment: { attachmentId: 'a2', mediaType: 'image/jpeg' } },
    ]);

    const prepared = await prepare(event);

    const block = (prepared.data.message as { content: Array<{ image?: { mediaType: string; bytes: Uint8Array } }> }).content[0];
    expect(block?.image?.mediaType).toBe('image/jpeg');
    expect(Array.from(block?.image?.bytes ?? [])).toEqual([4, 5]);
  });

  it('同一附件只读一次，已解析与 offloaded 的块保持原样', async () => {
    const already = { bytes: new Uint8Array([9]) };
    const attachments = {
      imageHostPath: vi.fn(() => join(tmpdir(), 'qqterm-missing.png')),
      readImage: vi.fn().mockResolvedValue({ data: new Uint8Array([7]) }),
    };
    const prepare = createEventImagePreparer(attachments, createLogger());
    const event = messageEvent([
      { type: 'image', attachment: { attachmentId: 'a3', mediaType: 'image/png' } },
      { type: 'image', attachment: { attachmentId: 'a3', mediaType: 'image/png' } },
      { type: 'image', image: already },
      { type: 'image', offloaded: true, attachment: { attachmentId: 'a4' } },
    ]);

    const prepared = await prepare(event);

    expect(attachments.readImage).toHaveBeenCalledTimes(1);
    const content = (prepared.data.message as { content: Array<{ image?: unknown }> }).content;
    expect(content[0]?.image).toBeDefined();
    expect(content[1]?.image).toBeUndefined();
    expect(content[2]?.image).toBe(already);
    expect(content[3]?.image).toBeUndefined();
  });

  it('缺少 mediaType 的块保持原样', async () => {
    const attachments = {
      imageHostPath: vi.fn(() => join(tmpdir(), 'qqterm-missing.png')),
      readImage: vi.fn().mockResolvedValue({ data: new Uint8Array([8]) }),
    };
    const prepare = createEventImagePreparer(attachments, createLogger());
    const event = messageEvent([
      { type: 'image', attachment: { attachmentId: 'a6' } },
    ]);

    const prepared = await prepare(event);

    const content = (prepared.data.message as { content: Array<{ image?: unknown }> }).content;
    expect(content[0]?.image).toBeUndefined();
    expect(attachments.readImage).not.toHaveBeenCalled();
  });

  it('没有附件服务时保持原块', async () => {
    const prepare = createEventImagePreparer(undefined, createLogger());
    const event = messageEvent([
      { type: 'image', attachment: { attachmentId: 'a5', mediaType: 'image/png' } },
    ]);

    expect(await prepare(event)).toEqual(event);
  });
});
