import { describe, it, expect } from 'vitest';
import { latestCompletedPrefixBoundary } from '../../../src/features/session/session-manager.ts';
import type { SessionEvent } from '../../../src/features/events.ts';

const ev = (seq: number, kind: SessionEvent['kind']) =>
  ({ kind, seq, time: 1 }) as SessionEvent;

const appendUser = (seq: number) =>
  ({ kind: 'user-message', seq, time: 1, text: '你好', append: true }) as SessionEvent;

describe('latestCompletedPrefixBoundary（复刻宿主 session-controller 语义）', () => {
  it('取最后一个 turn/end 的 seq', () => {
    const events = [ev(0, 'turn-start'), appendUser(1), ev(2, 'turn-end'), ev(3, 'turn-start'), ev(4, 'turn-end')];
    expect(latestCompletedPrefixBoundary(events)).toBe(4);
  });

  it('turn/end 之后的独立事件（非新 turn 开始）纳入边界', () => {
    const events = [ev(0, 'turn-end'), ev(1, 'other'), ev(2, 'other')];
    expect(latestCompletedPrefixBoundary(events)).toBe(2);
  });

  it('遇到 turn/start / user append / inbox spliced 即截止', () => {
    for (const next of [ev(2, 'turn-start'), appendUser(2), ev(2, 'inbox-spliced')]) {
      const events = [ev(0, 'turn-end'), ev(1, 'other'), next];
      expect(latestCompletedPrefixBoundary(events)).toBe(1);
    }
  });

  it('无完成 turn 时返回 undefined（无法 fork）', () => {
    expect(latestCompletedPrefixBoundary([ev(0, 'turn-start'), appendUser(1)])).toBeUndefined();
    expect(latestCompletedPrefixBoundary([])).toBeUndefined();
  });
});
