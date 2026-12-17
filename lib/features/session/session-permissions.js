const PERMISSION_SETTINGS_NS = 'permission';
function errorText(err) {
    return err instanceof Error ? err.message : String(err);
}
/** 权限预设（沙箱模式 + 审批策略）的读写与投影；不持有会话生命周期 */
export class SessionPermissions {
    host;
    logger;
    pending;
    context;
    constructor(host, logger, pending, context) {
        this.host = host;
        this.logger = logger;
        this.pending = pending;
        this.context = context;
    }
    service() {
        return this.host.permissionPresets();
    }
    /** 宿主的全量预设名（配置表顺序 + 在线的 auto） */
    namesOf(presets) {
        return Array.isArray(presets.names) ? presets.names : [];
    }
    names() {
        return this.namesOf(this.service());
    }
    /** 把预设写进指定会话（新建会话时落待定权限用） */
    setForSession(sessionId, preset) {
        this.service().set(sessionId, preset);
    }
    /** 能当部署默认的预设名：宿主 defaultOptions；投影缺失时退回配置键（去掉会话级的 auto） */
    deploymentDefaultNames(presets) {
        try {
            const options = presets.catalog?.().defaultOptions;
            if (options)
                return options.map((option) => option.value);
        }
        catch (err) {
            this.logger.debug(`permission catalog unavailable: ${errorText(err)}`);
        }
        return this.namesOf(presets).filter((name) => name !== 'auto' && name !== 'custom');
    }
    /** 权限预设当前/默认两行视图 */
    getView() {
        const record = this.context.currentRecord(this.context.sessionKey());
        const presets = this.service();
        const defaultPreset = this.defaultPreset(presets);
        return {
            hasSession: record !== undefined,
            current: this.currentOf(presets, record) ?? defaultPreset,
            pendingAuto: record === undefined && this.pending.permission === 'auto',
            default: defaultPreset,
        };
    }
    /**
     * 某 chat 当前会话生效的权限预设。
     *
     * 会话还在内存里就读它自己的投影；会话还没起来时退回宿主默认预设——下一条
     * 消息创建出来的会话就是按这个默认值走的。
     */
    getPreset(sessionId) {
        const presets = this.service();
        const record = sessionId === undefined
            ? this.context.currentRecord(this.context.sessionKey())
            : this.context.findRecord(sessionId);
        return this.currentOf(presets, record) ?? this.defaultPreset(presets);
    }
    /** 会话自己或待定的权限预设；取不到时返回 undefined，由调用方回落到部署默认 */
    currentOf(presets, record) {
        if (record) {
            try {
                return presets.current(record.sessionId);
            }
            catch (err) {
                this.logger.debug(`permission state unavailable: key=${record.sessionKey} ${errorText(err)}`);
            }
            return undefined;
        }
        const pending = this.pending.permission;
        if (pending !== undefined && this.namesOf(presets).includes(pending))
            return pending;
        return undefined;
    }
    /**
     * 部署默认权限预设：现读宿主事实，读坏时按配置里可作默认的预设回退。
     *
     * 读视图只做无副作用回退；回正写回放在新建会话这类写路径。
     */
    defaultPreset(presets = this.service()) {
        try {
            return presets.defaultPreset;
        }
        catch (err) {
            this.logger.debug(`default permission preset unreadable: ${errorText(err)}`);
            return this.deploymentDefaultNames(presets)[0];
        }
    }
    /** 建新会话前确认部署默认可读；读坏时回正配置，避免拖住新会话 */
    repairUnreadableDefault() {
        let presets;
        try {
            presets = this.service();
        }
        catch (err) {
            this.logger.debug(`permission presets unavailable: ${errorText(err)}`);
            return;
        }
        try {
            void presets.defaultPreset;
        }
        catch (err) {
            const fallback = this.deploymentDefaultNames(presets)[0];
            if (!fallback)
                return;
            this.logger.warn(`default permission preset unreadable, restoring ${fallback}: ${errorText(err)}`);
            this.restoreDefault(fallback);
        }
    }
    /** 这个预设能不能当部署默认（会话级 auto 与派生的 custom 不行） */
    isDeploymentDefault(presets, preset) {
        return this.deploymentDefaultNames(presets).includes(preset);
    }
    /** 写回部署默认预设（自愈，失败只记日志，不影响展示） */
    restoreDefault(preset) {
        try {
            void this.context
                .settings()
                .update(PERMISSION_SETTINGS_NS, { defaultPreset: preset })
                .catch((err) => {
                this.logger.warn(`default permission restore failed: preset=${preset} ${errorText(err)}`);
            });
        }
        catch (err) {
            this.logger.warn(`default permission restore failed: preset=${preset} ${errorText(err)}`);
        }
    }
    /** 可切换的权限预设：宿主的 names（配置表顺序 + 在线的 auto） */
    list() {
        const presets = this.service();
        try {
            return this.namesOf(presets).map((name) => {
                const option = presets.optionOf?.(name);
                return { id: name, name: option?.name, description: option?.description };
            });
        }
        catch (err) {
            this.logger.warn(`list permission presets failed: ${errorText(err)}`);
            return [];
        }
    }
    /**
     * 切换权限预设（沙箱模式 + 审批策略立即生效）。
     *
     * 有会话时写进这个会话（下一轮生效）；没有会话时记成下一条消息要建的会话的
     * 待定值。带 `--default` 才同时写部署默认预设；写默认失败只记日志，不回滚
     * 已生效的当前值。auto 是会话级预设，不能写成部署默认。
     */
    async set(preset, options = {}) {
        const key = this.context.sessionKey();
        const presets = this.service();
        const names = this.namesOf(presets);
        if (!names.includes(preset))
            return { ok: false, reason: 'unknown-preset' };
        const writeDefault = options.writeDefault === true;
        const record = this.context.currentRecord(key);
        const defaultPreset = this.defaultPreset(presets);
        const current = this.currentOf(presets, record) ?? defaultPreset;
        const currentSame = current === preset;
        const defaultSame = defaultPreset === preset;
        const defaultable = this.isDeploymentDefault(presets, preset);
        const viewOf = (currentAfter, defaultAfter) => ({
            hasSession: record !== undefined,
            current: currentAfter,
            pendingAuto: record === undefined && this.pending.permission === 'auto',
            default: defaultAfter,
        });
        if (writeDefault && !defaultable) {
            this.logger.debug(`permission switch refused (not defaultable): key=${key} preset=${preset}`);
            return { ok: false, reason: 'not-defaultable' };
        }
        if (currentSame && (!writeDefault || defaultSame)) {
            this.logger.debug(`permission switch skipped (already current): key=${key} preset=${preset}`);
            return {
                ok: true,
                preset,
                unchanged: true,
                ...(preset === 'auto' ? { sessionOnly: true } : {}),
                ...(writeDefault ? { defaultChanged: false } : {}),
                view: viewOf(current, defaultPreset),
            };
        }
        if (!currentSame) {
            if (!record) {
                this.pending.permission = preset;
            }
            else {
                try {
                    presets.set(record.sessionId, preset);
                }
                catch (err) {
                    const message = errorText(err);
                    this.logger.warn(`permission switch failed: key=${key} preset=${preset} err=${message}`);
                    return { ok: false, reason: 'failed', message };
                }
            }
        }
        let defaultChanged = false;
        let defaultError;
        if (writeDefault && !defaultSame) {
            try {
                await this.context.settings().update(PERMISSION_SETTINGS_NS, { defaultPreset: preset });
                defaultChanged = true;
            }
            catch (err) {
                defaultError = errorText(err);
                this.logger.warn(`default permission switch failed: key=${key} preset=${preset} err=${defaultError}`);
            }
        }
        this.logger.info(`permission switched: key=${key} preset=${preset}`);
        return {
            ok: true,
            preset,
            ...(currentSame ? { unchanged: true } : {}),
            ...(defaultChanged ? { defaultChanged: true } : {}),
            ...(defaultError !== undefined ? { defaultError } : {}),
            ...(preset === 'auto' ? { sessionOnly: true } : {}),
            view: viewOf(currentSame ? current : preset, writeDefault && defaultChanged ? preset : defaultPreset),
        };
    }
}
//# sourceMappingURL=session-permissions.js.map