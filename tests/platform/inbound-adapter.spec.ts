import { describe, expect, it } from 'vitest';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { QUOTE_CONTENT_LIMIT } from '../../src/platform/inbound-state.ts';
import { toInboundMessage } from '../../src/platform/inbound-adapter.ts';
import type { InboundState } from '../../src/platform/inbound-state.ts';

function ctx(message: Record<string, unknown>, state: InboundState): MiddlewareContext {
  return { message, state } as unknown as MiddlewareContext;
}

describe('toInboundMessage 附件配对', () => {
  it('当前消息的同名同类型附件按原下标配各自的本地路径', () => {
    const message = toInboundMessage(ctx({
      content: '',
      attachments: [
        { content_type: 'image/png', filename: 'same.png', url: 'https://x/1' },
        { content_type: 'image/png', filename: 'same.png', url: 'https://x/2' },
      ],
    }, {
      downloadedFiles: [
        { index: 0, filename: 'same.png', contentType: 'image', localPath: '/tmp/1.png' },
        { index: 1, filename: 'same.png', contentType: 'image', localPath: '/tmp/2.png' },
      ],
    }));

    expect(message.attachments.map(attachment => attachment.localPath)).toEqual(['/tmp/1.png', '/tmp/2.png']);
  });

  it('引用附件按原下标配本地路径，并按共享上限判截断', () => {
    const message = toInboundMessage(ctx({ content: 'hi' }, {
      quote: {
        source: 'store',
        entry: { content: 'x'.repeat(QUOTE_CONTENT_LIMIT) },
        attachments: [
          { contentType: 'image/png', filename: 'same.png' },
          { contentType: 'image/png', filename: 'same.png', url: 'https://x/2' },
        ],
      },
      downloadedQuoteFiles: [
        { index: 1, filename: 'same.png', contentType: 'image', localPath: '/tmp/q2.png' },
      ],
    }));

    expect(message.quote?.truncated).toBe(true);
    expect(message.quote?.attachments.map(attachment => attachment.localPath)).toEqual([undefined, '/tmp/q2.png']);
  });

  it('store 正文不足上限不算截断', () => {
    const message = toInboundMessage(ctx({ content: 'hi' }, {
      quote: { source: 'store', entry: { content: 'short' }, attachments: [] },
    }));

    expect(message.quote?.truncated).toBe(false);
  });
});
