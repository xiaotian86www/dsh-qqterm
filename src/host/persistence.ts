/** 宿主状态端口：插件操作、更新检查与热重载状态按业务字段存取，文件布局与校验由持久层负责。 */
import type { PluginOpState, PluginUpdateCache } from '../features/commands/plugin-admin.ts';
import type { ReloadState } from './reload/state.ts';

export interface HostStatePersistence {
  readPluginOp(): PluginOpState | undefined;
  writePluginOp(state: PluginOpState): void;
  readUpdateCache(): PluginUpdateCache | undefined;
  writeUpdateCache(cache: PluginUpdateCache): void;
  readReloadState(): ReloadState | undefined;
  writeReloadState(state: ReloadState): void;
}