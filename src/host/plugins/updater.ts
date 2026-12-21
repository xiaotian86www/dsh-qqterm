/**
 * 后台检查插件更新。
 *
 * 只写 profile 维度的缓存，不自动安装，也不主动发 QQ 消息（主动推送有额度）：
 * `/plugins` 从缓存里读更新入口，由用户决定何时点。
 */
import { errorText } from '../../errors.ts';
import type { Logger } from '../../types.ts';
import type { PluginInstaller } from './index.ts';

/** 启动后延迟：先让扫码 / 登录 / 会话恢复跑完，别和启动抢网络 */
export const CHECK_DELAY_MS = 120_000;
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function startUpdateCheck(installer: PluginInstaller, logger: Logger): () => void {
  const run = (): void => {
    void installer.checkUpdates().catch((err: unknown) => {
      logger.warn(`插件更新检查失败: ${errorText(err)}`);
    });
  };
  // 长生命周期定时器不能继承 HMR 事务上下文，由调用方（装配根）放在事务外启动。
  const first = setTimeout(run, CHECK_DELAY_MS);
  const every = setInterval(run, CHECK_INTERVAL_MS);
  first.unref?.();
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
