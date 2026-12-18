import { describe, expect, it } from 'vitest';
import { errorMessage, errorText } from '../src/errors.ts';

describe('errorMessage', () => {
  it('保留完整错误消息', () => {
    expect(errorMessage(new Error('x'.repeat(400)))).toBe('x'.repeat(400));
    expect(errorMessage('plain')).toBe('plain');
  });
});

describe('errorText', () => {
  it('截断超长错误消息', () => {
    const text = errorText(new Error('x'.repeat(400)), 10);
    expect(text).toBe(`${'x'.repeat(10)}…`);
  });

  it('非 Error 值转成字符串', () => {
    expect(errorText('plain')).toBe('plain');
  });
});
