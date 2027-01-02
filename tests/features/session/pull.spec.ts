/**
 * /pull 的判定：待办只认 QQ 通道的 pending 状态，消息取自会话日志。
 *
 * 纯函数，不碰宿主；只验证判定顺序与「日志里的审批事件不参与判定」。
 */
import { describe, it, expect } from 'vitest';
import { pickPullUnits } from '../../../src/features/session/pull.ts';
import type { PullSnapshot, PullUnit } from '../../../src/features/session/pull.ts';
import type { SessionEvent } from '../../../src/features/events.ts';

function ev(seq: number, type: string, data?: unknown): SessionEvent {
  if (type === 'turn/start') return { seq, kind: 'turn-start' };
  if (type === 'turn/end') return { seq, kind: 'turn-end', reason: 'complete' };
  if (type === 'assistant/message') {
    const message = (data as { message: { content: Extract<SessionEvent, { kind: 'assistant-message' }>['content'] } }).message;
    return { seq, kind: 'assistant-message', content: message.content };
  }
  return { seq, kind: 'other' };
}

function snapshot(events: SessionEvent[], over: Partial<PullSnapshot> = {}): PullSnapshot {
  return { events, awaitingApproval: false, awaitingQuestion: false, ...over };
}

/** 默认只回放一条时的判定 */
function pickOne(current: PullSnapshot): PullUnit | undefined {
  return pickPullUnits(current, 1)[0];
}

/** 回放单元的可读形态，断言顺序用 */
function shape(units: PullUnit[]): string[] {
  return units.map((unit) => {
    if (unit.kind === 'approval') return '审批';
    if (unit.kind === 'question') return '问题';
    return unit.content
      .map((block) => (block.type === 'text' ? block.text : `[${block.type}]`))
      .join('');
  });
}

function assistant(seq: number, content: Extract<SessionEvent, { kind: 'assistant-message' }>['content'], turn = 1): SessionEvent {
  return ev(seq, 'assistant/message', { turn, step: 1, message: { role: 'assistant', content } });
}

describe('pickPullUnits', () => {
  it('通道挂着审批时重发审批', () => {
    const unit = pickOne(
      snapshot(
        [
          ev(1, 'turn/start', { turn: 1 }),
          ev(2, 'approval/asked', { id: 'ap1', toolName: 'bash' }),
          assistant(3, [{ type: 'text', text: '正要执行' }]),
        ],
        { awaitingApproval: true },
      ),
    );

    expect(unit).toEqual({ kind: 'approval' });
  });

  it('审批已从通道结算就继续往下找消息', () => {
    const unit = pickOne(
      snapshot([
        ev(1, 'turn/start', { turn: 1 }),
        ev(2, 'approval/asked', { id: 'ap1', toolName: 'bash' }),
        ev(3, 'approval/decided', { id: 'ap1', outcome: 'allowed-once' }),
        assistant(4, [{ type: 'text', text: '做完了' }]),
      ]),
    );

    expect(unit).toMatchObject({ kind: 'message' });
  });

  it('日志里只有 asked 没有 decided、通道也没挂审批时不算待办', () => {
    const unit = pickOne(
      snapshot([
        ev(1, 'turn/start', { turn: 1 }),
        ev(2, 'approval/asked', { id: 'ap1', toolName: 'bash' }),
        assistant(3, [{ type: 'text', text: '半截' }]),
      ]),
    );

    expect(unit).toMatchObject({ kind: 'message' });
  });

  it('没有待审批时优先重发还在等回答的问题', () => {
    const unit = pickOne(
      snapshot([ev(1, 'turn/start', { turn: 1 }), assistant(2, [{ type: 'text', text: '要选一个' }])], {
        awaitingQuestion: true,
      }),
    );

    expect(unit).toEqual({ kind: 'question' });
  });

  it('审批与问题同时挂着时审批优先', () => {
    const unit = pickOne(
      snapshot([assistant(1, [{ type: 'text', text: '上一条' }])], {
        awaitingApproval: true,
        awaitingQuestion: true,
      }),
    );

    expect(unit).toEqual({ kind: 'approval' });
  });

  it('没有消息也没有待办时返回 undefined', () => {
    expect(pickOne(snapshot([]))).toBeUndefined();
    expect(pickOne(snapshot([ev(1, 'turn/start', { turn: 1 }), ev(2, 'turn/end', { turn: 1 })]))).toBeUndefined();
  });

  it('取最近一条有内容的助手消息：空文本与已卸下的图片不算', () => {
    const unit = pickOne(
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

  it('审批与消息并存时先重发审批', () => {
    const unit = pickOne(
      snapshot(
        [
          ev(1, 'turn/start', { turn: 1 }),
          ev(2, 'approval/asked', { id: 'old', toolName: 'bash' }),
          ev(3, 'approval/decided', { id: 'old', outcome: 'rejected' }),
          ev(4, 'turn/end', { turn: 1 }),
          ev(5, 'turn/start', { turn: 2 }),
          ev(6, 'approval/asked', { id: 'new', toolName: 'bash' }),
        ],
        { awaitingApproval: true },
      ),
    );

    expect(unit).toEqual({ kind: 'approval' });
  });
});

describe('pickPullUnits 多条', () => {
  it('按时间从早到晚回放最近多条消息', () => {
    const units = pickPullUnits(
      snapshot([
        assistant(1, [{ type: 'text', text: '第一条' }]),
        assistant(2, [{ type: 'text', text: '第二条' }]),
        assistant(3, [{ type: 'text', text: '第三条' }]),
      ]),
      2,
    );

    expect(shape(units)).toEqual(['第二条', '第三条']);
  });

  it('条数比实际消息多时有多少回放多少', () => {
    const units = pickPullUnits(snapshot([assistant(1, [{ type: 'text', text: '只有一条' }])]), 5);

    expect(shape(units)).toEqual(['只有一条']);
  });

  it('待审批算最新一条，剩下的名额从消息里往前补', () => {
    const units = pickPullUnits(
      snapshot(
        [
          assistant(1, [{ type: 'text', text: '上一条' }], 1),
          ev(2, 'turn/end', { turn: 1 }),
          ev(3, 'turn/start', { turn: 2 }),
          assistant(4, [{ type: 'text', text: '正要执行' }], 2),
          ev(5, 'approval/asked', { id: 'ap1', toolName: 'bash' }),
        ],
        { awaitingApproval: true },
      ),
      3,
    );

    expect(shape(units)).toEqual(['上一条', '正要执行', '审批']);
  });

  it('待回答算最新一条，同样能再往前补消息', () => {
    const units = pickPullUnits(
      snapshot(
        [
          assistant(1, [{ type: 'text', text: '背景' }], 1),
          ev(2, 'turn/end', { turn: 1 }),
          ev(3, 'turn/start', { turn: 2 }),
          assistant(4, [{ type: 'text', text: '要选一个' }], 2),
        ],
        { awaitingQuestion: true },
      ),
      2,
    );

    expect(shape(units)).toEqual(['要选一个', '问题']);
  });
});
