import { describe, expect, it, vi } from 'vitest';
import type { QQBot } from '@tencent-connect/qqbot-nodejs';
import type { QQTermConfig } from '../../src/config.ts';
import { ConfigSchema } from '../../src/config.ts';
import type { Logger } from '../../src/types.ts';
import type { ReplyStore } from '../../src/platform/reply-store.ts';

const { tag, quoteRefCalls } = vi.hoisted(() => ({
  tag: (name: string) => Object.assign(async () => {}, { __tag: name }),
  quoteRefCalls: [] as unknown[],
}));

vi.mock('@tencent-connect/qqbot-nodejs', () => ({
  errorHandler: () => tag('errorHandler'),
  messageFilter: () => tag('messageFilter'),
  accessPolicy: () => tag('accessPolicy'),
  contentSanitizer: () => tag('contentSanitizer'),
  rateLimiter: () => tag('rateLimiter'),
  typingIndicator: () => tag('typingIndicator'),
  quoteRef: (options: unknown) => {
    quoteRefCalls.push(options);
    return tag('quoteRef');
  },
  envelopeFormatter: () => tag('envelopeFormatter'),
}));

vi.mock('../../src/platform/inbound-attachment.ts', () => ({
  attachmentProcessor: () => tag('attachmentProcessor'),
}));

import { setupMiddlewares } from '../../src/platform/middleware-setup.ts';
import { QUOTE_CONTENT_LIMIT } from '../../src/platform/inbound-state.ts';

describe('setupMiddlewares', () => {
  it('命令解析、回答拦截与并发排队不留在网关中间件链，附件在消息入口前下载', () => {
    const use = vi.fn();
    const config = ConfigSchema({ appId: 'app', appSecret: 'secret', access: { owner: 'user1' } } as QQTermConfig);
    const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    setupMiddlewares({
      bot: { use } as unknown as QQBot,
      config,
      logger,
      replyStore: {} as ReplyStore,
      mediaRoot: '/tmp/qqterm-media',
    });

    const tags = use.mock.calls
      .map(([fn]) => (fn as { __tag?: string }).__tag)
      .filter((tag): tag is string => tag !== undefined);
    expect(tags).toEqual([
      'errorHandler',
      'messageFilter',
      'accessPolicy',
      'contentSanitizer',
      'rateLimiter',
      'quoteRef',
      'attachmentProcessor',
      'typingIndicator',
      'envelopeFormatter',
    ]);
    expect(quoteRefCalls.at(-1)).toMatchObject({ contentLimit: QUOTE_CONTENT_LIMIT });
  });
});
