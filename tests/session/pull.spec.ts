/**
 * /pull 的判定：从日志事件里挑「最近一次到达过 QQ 的内容」。
 *
 * 纯函数，不碰宿主；只验证判定顺序与「冷会话 / 已关闭轮次不算待办」。
 */
import { describe, it, expect } from 'vitest';
import { pickPullUnit } from '../../src/session/pull.ts';
import type { PullEventLike, PullSnapshot } from '../../src/session/pull.ts';

function ev(seq: number, type: string, data?: unknown): PullEventLike {
  return { seq, type, data };
}

function snapshot(events: PullEventLike[], over: Partial<PullSnapshot> = {}): PullSnapshot {
  return { events, live: true, questions: [], ...over };
}

function assistant(seq: number, content: unknown[], turn = 1): PullEventLike {
  return ev(seq, 'assistant/message', { turn, step: 1, message: { role: 'assistant', content } });
}

describe('pickPullUnit', () => {
  it('本轮没结束、asked 没等到 decided 时重发审批', () => {
    const unit = pickPullUnit(
      snapshot([
        ev(1, 'turn/start', { turn: 1 }),
        ev(2, 'approval/asked', { id: 'ap1', toolName: 'bash' }),
        assistant(3, [{ type: 'text', text: '正要执行' }]),
      ]),
    );

    expect(unit).toEqual({ kind: 'approval' });
  });

  it('审批已决定就继续往下找消息', () => {
    const unit = pickPullUnit(
      snapshot([
        ev(1, 'turn/start', { turn: 1 }),
        ev(2, 'approval/asked', { id: 'ap1', toolName: 'bash' }),
        ev(3, 'approval/decided', { id: 'ap1', outcome: 'allowed-once' }),
        assistant(4, [{ type: 'text', text: '做完了' }]),
      ]),
    );

    expect(unit).toMatchObject({ kind: 'message' });
  });

  it('没有待审批时优先重发还在等回答的问题', () => {
    const unit = pickPullUnit(
      snapshot([ev(1, 'turn/start', { turn: 1 }), assistant(2, [{ type: 'text', text: '要选一个' }])], {
        questions: [{ callId: 'q1', questions: [{}] }],
      }),
    );

    expect(unit).toEqual({ kind: 'question' });
  });

  it('轮次已经结束：问题与审批都不再算待办', () => {
    const unit = pickPullUnit(
      snapshot(
        [
          ev(1, 'turn/start', { turn: 1 }),
          ev(2, 'approval/asked', { id: 'ap1', toolName: 'bash' }),
          ev(3, 'turn/end', { turn: 1, reason: 'completed' }),
          assistant(4, [{ type: 'text', text: '收尾' }]),
        ],
        { questions: [{ callId: 'q1', questions: [{}] }] },
      ),
    );

    expect(unit).toMatchObject({ kind: 'message' });
  });

  it('冷会话：崩溃尾巴不再算待办，只重发最近一条消息', () => {
    const unit = pickPullUnit(
      snapshot(
        [
          ev(1, 'turn/start', { turn: 1 }),
          ev(2, 'approval/asked', { id: 'ap1', toolName: 'bash' }),
          assistant(3, [{ type: 'text', text: '半截' }]),
        ],
        { live: false, questions: [{ callId: 'q1', questions: [{}] }] },
      ),
    );

    expect(unit).toMatchObject({ kind: 'message' });
  });

  it('没有消息也没有待办时返回 undefined', () => {
    expect(pickPullUnit(snapshot([]))).toBeUndefined();
    expect(pickPullUnit(snapshot([ev(1, 'turn/start', { turn: 1 }), ev(2, 'turn/end', { turn: 1 })]))).toBeUndefined();
  });

  it('取最近一条有内容的助手消息：空文本与已卸下的图片不算', () => {
    const unit = pickPullUnit(
      snapshot([
        ev(1, 'turn/start', { turn: 1 }),
        assistant(2, [{ type: 'text', text: '   ' }]),
        assistant(3, [{ type: 'image', offloaded: true }]),
        assistant(4, [{ type: 'text', text: '上一轮' }, { type: 'image', attachment: { mediaType: 'image/png' } }]),
        assistant(5, [{ type: 'text', text: '  ' }]),
      ]),
    );

    expect(unit).toMatchObject({ kind: 'message' });
    if (unit?.kind !== 'message') throw new Error('expected message');
    expect(unit.content).toHaveLength(2);
    expect(unit.content[0]).toMatchObject({ type: 'text', text: '上一轮' });
  });

  it('带上这条消息所在轮次声明的交付文件，不跨轮次', () => {
    const unit = pickPullUnit(
      snapshot([
        ev(1, 'turn/start', { turn: 1 }),
        assistant(2, [{ type: 'text', text: '早期消息' }]),
        ev(3, 'turn/end', { turn: 1 }),
        ev(4, 'turn/start', { turn: 2 }),
        assistant(5, [{ type: 'text', text: '文件在这里' }]),
        ev(6, 'deliverables/presented', { turn: 2, callId: 'c1', files: [{ path: '/repo/a.txt' }, { path: '/repo/b.md', description: '说明' }] }),
        ev(7, 'turn/end', { turn: 2 }),
      ]),
    );

    if (unit?.kind !== 'message') throw new Error('expected message');
    expect(unit.files).toEqual([
      { path: '/repo/a.txt' },
      { path: '/repo/b.md', description: '说明' },
    ]);
  });

  it('审批与消息并存时先重发审批，且只按最后一个未关闭轮次判定', () => {
    const unit = pickPullUnit(
      snapshot([
        ev(1, 'turn/start', { turn: 1 }),
        ev(2, 'approval/asked', { id: 'old', toolName: 'bash' }),
        ev(3, 'approval/decided', { id: 'old', outcome: 'rejected' }),
        ev(4, 'turn/end', { turn: 1 }),
        ev(5, 'turn/start', { turn: 2 }),
        ev(6, 'approval/asked', { id: 'new', toolName: 'bash' }),
      ]),
    );

    expect(unit).toEqual({ kind: 'approval' });
  });
});
