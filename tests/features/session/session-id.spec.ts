import { describe, it, expect } from 'vitest';
import { sessionTargetFailureText } from '../../../src/features/session/session-id.ts';

describe('sessionTargetFailureText — 只把宿主的类型化失败翻成回执', () => {
  it('缺少、按序号、过短与不唯一各有说法', () => {
    expect(sessionTargetFailureText({ ok: false, reason: 'empty', input: '' })).toBe('缺少目标（会话短 id）');
    expect(sessionTargetFailureText({ ok: false, reason: 'numeric', input: '12' }))
      .toBe('不能按序号选，用列表里的会话短 id（收到 12）');
    expect(sessionTargetFailureText({ ok: false, reason: 'too-short', input: 's:ab' }))
      .toBe('会话短 id 位数不足，列表里的短 id 可只写开头几位');
    expect(sessionTargetFailureText({ ok: false, reason: 'ambiguous', input: 's:abcd', count: 2 }))
      .toBe('id 前缀匹配到 2 个会话，多写几位再试');
  });

  it('找不到时带上输入，空输入用占位符', () => {
    expect(sessionTargetFailureText({ ok: false, reason: 'not-found', input: 's:deadbeef' }))
      .toBe('没有匹配的会话: s:deadbeef');
    expect(sessionTargetFailureText({ ok: false, reason: 'not-found', input: '  ' }))
      .toBe('没有匹配的会话: —');
  });
});
