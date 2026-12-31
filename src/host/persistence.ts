/** 宿主状态端口：插件操作与更新检查状态按业务字段存取，文件布局与校验由持久层负责。 */
import type { PluginOpState, PluginUpdateCache } from '../features/index.ts';

export interface HostStatePersistence {
  readPluginOp(): PluginOpState | undefined;
  writePluginOp(state: PluginOpState): void;
  readUpdateCache(): PluginUpdateCache | undefined;
  writeUpdateCache(cache: PluginUpdateCache): void;
}
