/**
 * QQ 用户消息的来源标记（经宿主端口创建）
 *
 * 回归点：`source.kind` 必须是 `'user'`；宿主的会话标题服务只对
 * `kind === 'user'` 的消息排期，写成其它值会让新建 QQ 会话显示「未命名会话」。
 */
import { describe, expect, it, vi } from 'vitest';
import { createHostAdapter } from '../../../src/host/adapter.ts';

describe('SessionHandle.send', () => {
  it('source.kind 是 user，宿主才会把它当人类消息（标题 / 大纲 / 最近提问）', () => {
    const followup = vi.fn();
    const raw = {
      id: 'session-12345678',
      status: 'idle',
      session: { header: { id: 'session-12345678' }, readEvents: async () => [] },
      followup,
      steer: vi.fn(),
      cancel: vi.fn(),
      whenIdle: async () => {},
      model: { select: vi.fn() },
    };
    const agents = { get: (id: string) => (id === raw.id ? raw : undefined), list: () => [raw] };
    const adapter = createHostAdapter({ get: (name: string) => (name === 'agents' ? agents : undefined) } as never);
    const handle = adapter.sessionControl().get(raw.id);
    if (handle === undefined) throw new Error('live session not found');

    handle.send('你好', 'followup');

    expect(followup).toHaveBeenCalledTimes(1);
    const message = followup.mock.calls[0]?.[0] as {
      role?: string;
      content?: Array<{ type?: string; text?: string }>;
      source?: { kind?: string };
    };
    expect(message.role).toBe('user');
    expect(message.source?.kind).toBe('user');
    expect(message.content).toEqual([{ type: 'text', text: '你好' }]);
  });
});
