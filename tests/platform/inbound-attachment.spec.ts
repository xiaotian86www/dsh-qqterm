import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import type { QQTermConfig } from '../../src/config.ts';
import { ConfigSchema } from '../../src/config.ts';
import type { Logger } from '../../src/types.ts';
import type { InboundQuoteState, InboundState } from '../../src/platform/inbound-state.ts';

vi.mock('../../src/platform/attachment.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/platform/attachment.ts')>();
  return {
    ...actual,
    downloadMediaAttachments: vi.fn(),
    downloadQuoteAttachments: vi.fn(),
  };
});

import { downloadMediaAttachments, downloadQuoteAttachments } from '../../src/platform/attachment.ts';
import { attachmentProcessor } from '../../src/platform/inbound-attachment.ts';

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const mediaRoot = '/tmp/qqterm-media';
const config: QQTermConfig = ConfigSchema({ appId: 'app', appSecret: 'secret', access: { owner: 'user1' } } as QQTermConfig);
const downloadMedia = vi.mocked(downloadMediaAttachments);
const downloadQuote = vi.mocked(downloadQuoteAttachments);

function context(attachments: unknown[], quote?: InboundQuoteState): MiddlewareContext {
  return {
    message: { attachments },
    state: quote === undefined ? {} : { quote },
  } as unknown as MiddlewareContext;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('attachmentProcessor', () => {
  it('当前消息与引用附件都下载，结果写进 state 供适配器补本地路径', async () => {
    const current = [{ filename: 'a.png', contentType: 'image', localPath: 'D:/media/a.png' }];
    const quoted = [{ filename: 'q.pdf', contentType: 'file', localPath: 'D:/media/q.pdf' }];
    downloadMedia.mockResolvedValue(current as never);
    downloadQuote.mockResolvedValue(quoted as never);
    const ctx = context(
      [{ content_type: 'image/png', filename: 'a.png', size: 2, url: 'https://example.com/a.png' }],
      { attachments: [{ filename: 'q.pdf', contentType: 'file', url: 'https://example.com/q.pdf', size: 3 }] },
    );
    const next = vi.fn(async () => {});

    await attachmentProcessor(config, logger, mediaRoot)(ctx, next);

    const state = ctx.state as InboundState;
    expect(state.downloadedFiles).toEqual(current);
    expect(state.downloadedQuoteFiles).toEqual(quoted);
    expect(downloadQuote).toHaveBeenCalledWith(
      [{ kind: 'file', filename: 'q.pdf', url: 'https://example.com/q.pdf' }],
      config.media,
      logger,
      mediaRoot,
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('引用附件下载失败仍放行消息并记录告警', async () => {
    downloadMedia.mockResolvedValue([]);
    downloadQuote.mockRejectedValue(new Error('network down'));
    const ctx = context([], { attachments: [{ filename: 'q.png', contentType: 'image/png', url: 'https://example.com/q.png' }] });
    const next = vi.fn(async () => {});

    await attachmentProcessor(config, logger, mediaRoot)(ctx, next);

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('network down'));
    expect(next).toHaveBeenCalledTimes(1);
  });
});
