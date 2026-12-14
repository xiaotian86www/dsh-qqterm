import { vi } from 'vitest';
import { createAsk } from '../../src/transport/ask.ts';
import type { Outbound } from '../../src/transport/send.ts';
import type { Ask } from '../../src/features/ports.ts';
import type { Logger } from '../../src/types.ts';

/** 测试用 logger：全部吞掉，需要断言时自行传入 */
export function testLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** 用真实 Ask 驱动通道测试：owner 默认 peer-qq，空串表示未配置 */
export function createTestAsk(send: Pick<Outbound, 'card'>, opts?: { owner?: string; logger?: Logger }): Ask {
  const owner = opts?.owner ?? 'peer-qq';
  return createAsk({
    sendCard: (sessionId, markdown, keyboard, ttlMs) => send.card(sessionId, markdown, keyboard, ttlMs),
    logger: opts?.logger ?? testLogger(),
    isOwner: (clicker) => owner !== '' && clicker === owner,
  });
}
