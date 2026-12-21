/**
 * SDK 的 QQBot.start() 只管单次连接，失败或网关终止关闭后不会自行重连；入站也走这条
 * WebSocket，断开后连 /status 都发不进来。所以本层必须在失败后重试，并防启动阶段卡死。
 * 连接内部的重连仍归 SDK。
 */
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';

export type GatewayPhase = 'starting' | 'connected' | 'retrying' | 'stopped';

export interface GatewayStatus {
  phase: GatewayPhase;
  /** 连续第几次启动尝试；连上后归零 */
  attempt: number;
  lastError?: string;
}

export interface GatewaySupervisorOptions {
  /** 启动一次连接；resolve 表示本次连接结束（被 stop 或超时 abort），reject 表示启动失败 */
  start(signal: AbortSignal): Promise<void>;
  logger: Pick<Logger, 'warn' | 'error'>;
  /** 启动后多久没收到 READY/RESUMED 就判定卡死并重来 */
  readyTimeoutMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface GatewaySupervisor {
  /** 启动监督循环；立即返回，后续重试都在后台 */
  run(): void;
  /** 停止当前尝试并禁止继续重试 */
  stop(): Promise<void>;
  markConnected(): void;
  status(): GatewayStatus;
}

const READY_TIMEOUT_MS = 30_000;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 60_000;

export function createGatewaySupervisor(options: GatewaySupervisorOptions): GatewaySupervisor {
  const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const baseDelayMs = options.baseDelayMs ?? BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? MAX_DELAY_MS;

  let phase: GatewayPhase = 'stopped';
  let attempt = 0;
  let lastError: string | undefined;
  let stopped = false;
  let started = false;
  let active: AbortController | undefined;
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeRetry: (() => void) | undefined;
  let loopPromise: Promise<void> | undefined;

  function clearReadyTimer(): void {
    if (readyTimer === undefined) return;
    clearTimeout(readyTimer);
    readyTimer = undefined;
  }

  function waitRetry(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      wakeRetry = resolve;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        wakeRetry = undefined;
        resolve();
      }, ms);
    });
  }

  function retryDelay(): number {
    return Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  }

  async function loop(): Promise<void> {
    while (!stopped) {
      attempt += 1;
      phase = 'starting';
      lastError = undefined;

      const controller = new AbortController();
      active = controller;
      let timedOut = false;
      readyTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, readyTimeoutMs);

      try {
        await options.start(controller.signal);
        if (stopped) break;
        // start() 正常返回只有两种可能：被 stop，或连接被超时看门狗 abort。
        // 没收到 READY/RESUMED 就结束的，一律按失败重来。
        throw new Error(
          timedOut
            ? `启动超时（${Math.round(readyTimeoutMs / 1000)}s 内未收到 READY/RESUMED）`
            : '连接已结束',
        );
      } catch (err) {
        if (stopped) break;
        lastError = errorMessage(err);
        clearReadyTimer();
        attempt = Math.max(1, attempt);
        const wait = retryDelay();
        phase = 'retrying';
        options.logger.warn(
          `[qqterm] 网关未连上（第 ${attempt} 次）: ${lastError}；${Math.round(wait / 1000)}s 后重试`,
        );
        await waitRetry(wait);
      } finally {
        clearReadyTimer();
        if (active === controller) active = undefined;
      }
    }
    phase = 'stopped';
  }

  return {
    run(): void {
      if (started || stopped) return;
      started = true;
      phase = 'starting';
      loopPromise = loop().catch((err: unknown) => {
        phase = 'stopped';
        options.logger.error(`[qqterm] 网关监督器异常退出: ${errorMessage(err)}`);
      });
    },

    async stop(): Promise<void> {
      if (stopped) {
        await loopPromise;
        return;
      }
      stopped = true;
      phase = 'stopped';
      clearReadyTimer();
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      wakeRetry?.();
      wakeRetry = undefined;
      active?.abort();
      await loopPromise;
    },

    markConnected(): void {
      if (stopped) return;
      clearReadyTimer();
      attempt = 0;
      lastError = undefined;
      phase = 'connected';
    },

    status(): GatewayStatus {
      return lastError === undefined ? { phase, attempt } : { phase, attempt, lastError };
    },
  };
}
