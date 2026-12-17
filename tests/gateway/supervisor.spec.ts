import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGatewaySupervisor } from '../../src/platform/supervisor.ts';

const logger = { warn: vi.fn(), error: vi.fn() };

function pendingStart(): { start: (signal: AbortSignal) => Promise<void>; signals: AbortSignal[] } {
  const signals: AbortSignal[] = [];
  return {
    signals,
    start: (signal) => {
      signals.push(signal);
      return new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  logger.warn.mockReset();
  logger.error.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createGatewaySupervisor', () => {
  it('启动失败后按退避重试，连上后清零重试计数', async () => {
    const pending = pendingStart();
    const start = vi
      .fn()
      .mockImplementationOnce(() => Promise.reject(new Error('token failed')))
      .mockImplementation(pending.start);
    const supervisor = createGatewaySupervisor({
      start,
      logger,
      readyTimeoutMs: 30_000,
      baseDelayMs: 1_000,
      maxDelayMs: 8_000,
    });

    supervisor.run();
    await vi.advanceTimersByTimeAsync(0);

    expect(start).toHaveBeenCalledTimes(1);
    expect(supervisor.status()).toEqual({
      phase: 'retrying',
      attempt: 1,
      lastError: 'token failed',
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('网关未连上'));

    // 退避 1s：没到点不重试
    await vi.advanceTimersByTimeAsync(999);
    expect(start).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(2);
    expect(supervisor.status().phase).toBe('starting');

    supervisor.markConnected();
    expect(supervisor.status()).toEqual({ phase: 'connected', attempt: 0 });

    await supervisor.stop();
    expect(pending.signals[0]?.aborted).toBe(true);
  });

  it('启动后迟迟没有 READY/RESUMED 会主动断开并重来', async () => {
    const pending = pendingStart();
    const start = vi.fn(pending.start);
    const supervisor = createGatewaySupervisor({
      start,
      logger,
      readyTimeoutMs: 1_000,
      baseDelayMs: 100,
      maxDelayMs: 100,
    });

    supervisor.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(pending.signals[0]?.aborted).toBe(true);
    expect(supervisor.status()).toMatchObject({ phase: 'retrying', attempt: 1 });
    expect(supervisor.status().lastError).toContain('启动超时');

    await vi.advanceTimersByTimeAsync(100);
    expect(start).toHaveBeenCalledTimes(2);
    expect(supervisor.status().phase).toBe('starting');

    await supervisor.stop();
    expect(pending.signals[1]?.aborted).toBe(true);
  });

  it('stop 会中止在途连接，之后不再启动', async () => {
    const pending = pendingStart();
    const start = vi.fn(pending.start);
    const supervisor = createGatewaySupervisor({
      start,
      logger,
      readyTimeoutMs: 30_000,
      baseDelayMs: 5_000,
      maxDelayMs: 5_000,
    });

    supervisor.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.status().phase).toBe('starting');

    await supervisor.stop();
    expect(pending.signals[0]?.aborted).toBe(true);
    expect(supervisor.status()).toEqual({ phase: 'stopped', attempt: 1 });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('重试等待中 stop 会立即结束，不再启动', async () => {
    const start = vi.fn(() => Promise.reject(new Error('boom')));
    const supervisor = createGatewaySupervisor({
      start,
      logger,
      readyTimeoutMs: 30_000,
      baseDelayMs: 5_000,
      maxDelayMs: 5_000,
    });

    supervisor.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.status().phase).toBe('retrying');

    await supervisor.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(start).toHaveBeenCalledTimes(1);
    expect(supervisor.status()).toEqual({ phase: 'stopped', attempt: 1, lastError: 'boom' });
  });
});
