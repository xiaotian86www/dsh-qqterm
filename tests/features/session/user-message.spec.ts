/**
 * QQ 用户消息的来源标记（经宿主端口创建）
 *
 * 回归点：`source.kind` 必须是 `'user'`；宿主的会话标题服务只对
 * `kind === 'user'` 的消息排期，写成其它值会让新建 QQ 会话显示「未命名会话」。
 */
import { describe, expect, it } from 'vitest';
import { createHostAdapter } from '../../../src/host/adapter.ts';

describe('HostPort.createUserMessage', () => {
  it('source.kind 是 user，宿主才会把它当人类消息（标题 / 大纲 / 最近提问）', () => {
    const message = createHostAdapter({} as never).createUserMessage('你好') as {
      role?: string;
      content?: Array<{ type?: string; text?: string }>;
      source?: { kind?: string };
    };

    expect(message.role).toBe('user');
    expect(message.source?.kind).toBe('user');
    expect(message.content).toEqual([{ type: 'text', text: '你好' }]);
  });
});
