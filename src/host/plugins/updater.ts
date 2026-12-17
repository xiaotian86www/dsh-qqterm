/**
 * 后台检查插件更新
 *
 * 启动后先等一会（登录、扫码都已完成），之后每 6 小时查一次 registry：
 * 对每个「可自动更新」的包问一遍新版本，结果写进 profile 维度的缓存文件。
 *
 * 检查本身不打扰任何人 —— 不发 QQ 消息（主动推送有额度），也不自动安装：
 * `/plugins` 列表从缓存里读，行尾标 `→ 新版本` 并带更新入口，由用户决定何时点。
 */
import { errorText } from '../../errors.ts';
import type { Logger } from '../../types.ts';
import type { PluginInstaller } from './index.ts';

/** 启动后延迟：先让扫码 / 登录 / 会话恢复跑完，别和启动抢网络 */
export const CHECK_DELAY_MS = 120_000;
/** 检查周期：请求按包计，6 小时足够发现新版本 */
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 启动定时检查并返回停止函数；定时器由宿主/装配根的停止流程收掉。 */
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
