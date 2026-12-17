/** 宿主侧状态文件：插件操作与更新检查、热重载，均按 profile 目录摘要隔离。 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { parsePluginOpState, parsePluginUpdateCache } from "../host/plugins/state.js";
import { parseReloadState } from "../host/reload/state.js";
import { PLUGIN_HOME } from "../features/shared/dirs.js";
import { readJsonFile, writeJsonFile } from "./atomic-json.js";
export class HostStateStore {
    logger;
    opPath;
    updatesPath;
    reloadPath;
    constructor(options) {
        const home = options.homeDir ?? PLUGIN_HOME;
        const digest = createHash('sha1').update(options.profileDir).digest('hex').slice(0, 8);
        this.logger = options.logger;
        this.opPath = resolve(home, 'plugin-ops', `${digest}.json`);
        this.updatesPath = resolve(home, 'plugin-ops', `updates-${digest}.json`);
        this.reloadPath = resolve(home, 'reload', `${digest}.json`);
    }
    readPluginOp() {
        return parsePluginOpState(readJsonFile(this.opPath, '插件操作状态', this.logger));
    }
    writePluginOp(state) {
        writeJsonFile(this.opPath, state, { label: '插件操作状态', logger: this.logger });
    }
    readUpdateCache() {
        return parsePluginUpdateCache(readJsonFile(this.updatesPath, '插件更新检查结果', this.logger));
    }
    writeUpdateCache(cache) {
        writeJsonFile(this.updatesPath, cache, { label: '插件更新检查结果', logger: this.logger });
    }
    readReloadState() {
        return parseReloadState(readJsonFile(this.reloadPath, '热重载状态', this.logger));
    }
    writeReloadState(state) {
        writeJsonFile(this.reloadPath, state, { label: '热重载状态', logger: this.logger });
    }
}
//# sourceMappingURL=host-state-store.js.map