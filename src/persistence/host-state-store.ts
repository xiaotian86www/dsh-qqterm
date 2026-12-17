/** 宿主侧状态文件：插件操作与更新检查、热重载，均按 profile 目录摘要隔离。 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { Logger } from '../types.ts';
import type { HostStatePersistence } from '../host/persistence.ts';
import type { PluginOpState, PluginUpdateCache } from '../features/commands/plugin-admin.ts';
import { parsePluginOpState, parsePluginUpdateCache } from '../host/plugins/state.ts';
import { parseReloadState, type ReloadState } from '../host/reload/state.ts';
import { PLUGIN_HOME } from '../features/shared/dirs.ts';
import { readJsonFile, writeJsonFile } from './atomic-json.ts';

export interface HostStateStoreOptions {
  profileDir: string;
  logger: Logger;
  homeDir?: string;
}

export class HostStateStore implements HostStatePersistence {
  private readonly logger: Logger;
  private readonly opPath: string;
  private readonly updatesPath: string;
  private readonly reloadPath: string;

  constructor(options: HostStateStoreOptions) {
    const home = options.homeDir ?? PLUGIN_HOME;
    const digest = createHash('sha1').update(options.profileDir).digest('hex').slice(0, 8);
    this.logger = options.logger;
    this.opPath = resolve(home, 'plugin-ops', `${digest}.json`);
    this.updatesPath = resolve(home, 'plugin-ops', `updates-${digest}.json`);
    this.reloadPath = resolve(home, 'reload', `${digest}.json`);
  }

  readPluginOp(): PluginOpState | undefined {
    return parsePluginOpState(readJsonFile(this.opPath, '插件操作状态', this.logger));
  }

  writePluginOp(state: PluginOpState): void {
    writeJsonFile(this.opPath, state, { label: '插件操作状态', logger: this.logger });
  }

  readUpdateCache(): PluginUpdateCache | undefined {
    return parsePluginUpdateCache(readJsonFile(this.updatesPath, '插件更新检查结果', this.logger));
  }

  writeUpdateCache(cache: PluginUpdateCache): void {
    writeJsonFile(this.updatesPath, cache, { label: '插件更新检查结果', logger: this.logger });
  }

  readReloadState(): ReloadState | undefined {
    return parseReloadState(readJsonFile(this.reloadPath, '热重载状态', this.logger));
  }

  writeReloadState(state: ReloadState): void {
    writeJsonFile(this.reloadPath, state, { label: '热重载状态', logger: this.logger });
  }
}