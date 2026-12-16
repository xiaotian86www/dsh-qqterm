/**
 * QQ 用户消息的来源标记（经宿主端口创建）
 *
 * 回归点：`source.kind` 必须是 `'user'`；宿主的会话标题服务只对
 * `kind === 'user'` 的消息排期，写成其它值会让新建 QQ 会话显示「未命名会话」。
 */
import { describe, expect, it, vi } from 'vitest';
import { createHostAdapter } from '../../../src/host/adapter.ts';

describe('AgentPort.followup 的用户消息', () => {
  it('source.kind 是 user，宿主才会把它当人类消息（标题 / 大纲 / 最近提问）', async () => {
    let captured: unknown;
    const agent = {
      id: 's1',
      status: 'idle',
      followup: (message: unknown) => { captured = message; return 'm-1'; },
      session: { header: { cwd: '/w' }, snapshotEvents: () => [], requestHeader: () => undefined },
      inbox: { nextTurn: [], nextStep: [] },
    };
    const services: Record<string, unknown> = {
      agents: { get: () => agent, create: async () => ({ agent, dispose: async () => {} }), resume: async () => ({ agent, dispose: async () => {} }) },
      sessionPersistence: { stat: async () => undefined },
      sessionQuery: { listSessions: async () => [], readTitleSnapshots: async () => [] },
      sessionTitle: { rename: () => ({}) },
    };
    const ctx = { ...services, get: (name: string) => services[name], on: vi.fn() };
    const adapter = createHostAdapter(ctx as never);

    expect(typeof adapter.followup(agent as never, '你好')).toBe('string');
    const message = captured as {
      role?: string;
      content?: Array<{ type?: string; text?: string }>;
      source?: { kind?: string };
    };
    expect(message.role).toBe('user');
    expect(message.source?.kind).toBe('user');
    expect(message.content).toEqual([{ type: 'text', text: '你好' }]);
  });
});
