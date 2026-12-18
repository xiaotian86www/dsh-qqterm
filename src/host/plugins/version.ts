/**
 * 从 registry 返回的版本列表里选一个可升级的版本（宿主策略）。
 *
 * 宿主的 versions 只列比已安装版本更新的版本，按新到旧排列；优先 latest
 * 标签，其次最新正式版，最后才退到预发布。不兼容、已废弃、不带 bundle 的跳过。
 */
import type { PluginVersionLike } from './types.ts';

export function pickLatestVersion(versions: readonly PluginVersionLike[]): PluginVersionLike | undefined {
  const usable = versions.filter(
    (item) => item.bundle && item.incompatible === undefined && item.deprecated === undefined,
  );
  return usable.find((item) => item.tags.includes('latest'))
    ?? usable.find((item) => !item.prerelease)
    ?? usable[0];
}
