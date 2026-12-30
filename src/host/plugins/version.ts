/** 宿主 versions 已按新到旧排列，且只列比已安装版本新的项。 */
import type { PluginVersionLike } from './types.ts';

export function pickLatestVersion(versions: readonly PluginVersionLike[]): PluginVersionLike | undefined {
  const usable = versions.filter(
    (item) => item.bundle && item.incompatible === undefined && item.deprecated === undefined,
  );
  return usable.find((item) => item.tags.includes('latest'))
    ?? usable.find((item) => !item.prerelease)
    ?? usable[0];
}
