import { errorMessage } from "../features/shared/utils.js";
const READY_TIMEOUT_MS = 30_000;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 60_000;
export function createGatewaySupervisor(options) {
    const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
    const baseDelayMs = options.baseDelayMs ?? BASE_DELAY_MS;
    const maxDelayMs = options.maxDelayMs ?? MAX_DELAY_MS;
    let phase = 'stopped';
    let attempt = 0;
    let lastError;
    let stopped = false;
    let started = false;
    let active;
    let readyTimer;
    let retryTimer;
    let wakeRetry;
    let loopPromise;
    function clearReadyTimer() {
        if (readyTimer === undefined)
            return;
        clearTimeout(readyTimer);
        readyTimer = undefined;
    }
    function waitRetry(ms) {
        return new Promise((resolve) => {
            wakeRetry = resolve;
            retryTimer = setTimeout(() => {
                retryTimer = undefined;
                wakeRetry = undefined;
                resolve();
            }, ms);
        });
    }
    function retryDelay() {
        return Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
    }
    async function loop() {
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
                if (stopped)
                    break;
                // start() 正常返回只有两种可能：被 stop，或连接被超时看门狗 abort。
                // 没收到 READY/RESUMED 就结束的，一律按失败重来。
                throw new Error(timedOut
                    ? `启动超时（${Math.round(readyTimeoutMs / 1000)}s 内未收到 READY/RESUMED）`
                    : '连接已结束');
            }
            catch (err) {
                if (stopped)
                    break;
                lastError = errorMessage(err);
                clearReadyTimer();
                attempt = Math.max(1, attempt);
                const wait = retryDelay();
                phase = 'retrying';
                options.logger.warn(`[qqterm] 网关未连上（第 ${attempt} 次）: ${lastError}；${Math.round(wait / 1000)}s 后重试`);
                await waitRetry(wait);
            }
            finally {
                clearReadyTimer();
                if (active === controller)
                    active = undefined;
            }
        }
        phase = 'stopped';
    }
    return {
        run() {
            if (started || stopped)
                return;
            started = true;
            phase = 'starting';
            loopPromise = loop().catch((err) => {
                phase = 'stopped';
                options.logger.error(`[qqterm] 网关监督器异常退出: ${errorMessage(err)}`);
            });
        },
        async stop() {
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
        markConnected() {
            if (stopped)
                return;
            clearReadyTimer();
            attempt = 0;
            lastError = undefined;
            phase = 'connected';
        },
        status() {
            return lastError === undefined ? { phase, attempt } : { phase, attempt, lastError };
        },
    };
}
//# sourceMappingURL=supervisor.js.map