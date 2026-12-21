/**
 * 从宿主 versions 选可升级版本：宿主已按新到旧排列，且只列比已安装版本新的项。
 * 不兼容、已废弃、不带 bundle 的跳过；优先 latest，其次最新正式版，最后退到预发布。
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
