/**
 * 后台更新检查单测：启动延迟、周期、卸载清理、失败只记日志
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { Logger } from '../../src/types.ts';
import type { PluginInstaller } from '../../../src/host/plugins/index.ts';
import { CHECK_DELAY_MS, CHECK_INTERVAL_MS, startUpdateCheck } from '../../../src/host/plugins/updater.ts';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

const installerWith = (check: () => Promise<void>): PluginInstaller =>
  ({ checkUpdates: check }) as unknown as PluginInstaller;

describe('startUpdateCheck', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(logger.warn).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('启动两分钟后查一次，之后每六小时一次', async () => {
    const checkUpdates = vi.fn(async () => {});
    startUpdateCheck(installerWith(checkUpdates), logger);

    expect(checkUpdates).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(CHECK_DELAY_MS);
    expect(checkUpdates).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(checkUpdates).toHaveBeenCalledTimes(2);
  });

  it('插件卸载后不再检查', async () => {
    const checkUpdates = vi.fn(async () => {});
    const dispose = startUpdateCheck(installerWith(checkUpdates), logger);

    await vi.advanceTimersByTimeAsync(CHECK_DELAY_MS);
    dispose();

    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 2);
    expect(checkUpdates).toHaveBeenCalledTimes(1);
  });

  it('检查失败只记 warn，不抛到宿主', async () => {
    startUpdateCheck(installerWith(async () => {
      throw new Error('boom');
    }), logger);

    await vi.advanceTimersByTimeAsync(CHECK_DELAY_MS);
    expect(logger.warn).toHaveBeenCalledOnce();
  });
});
