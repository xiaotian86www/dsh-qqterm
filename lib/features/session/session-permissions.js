import { errorMessage } from "../../errors.js";
const PERMISSION_SETTINGS_NS = 'permission';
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
    namesOf(presets) {
        return Array.isArray(presets.names) ? presets.names : [];
    }
    names() {
        return this.namesOf(this.service());
    }
    setForSession(sessionId, preset) {
        this.service().set(sessionId, preset);
    }
    deploymentDefaultNames(presets) {
        try {
            const options = presets.catalog?.().defaultOptions;
            if (options)
                return options.map((option) => option.value);
        }
        catch (err) {
            this.logger.debug(`permission catalog unavailable: ${errorMessage(err)}`);
        }
        return this.namesOf(presets).filter((name) => name !== 'auto' && name !== 'custom');
    }
    getView(sessionId) {
        const record = sessionId === undefined
            ? this.context.currentRecord(this.context.sessionKey())
            : this.context.findRecord(sessionId);
        const presets = this.service();
        const defaultPreset = this.defaultPreset(presets);
        return {
            hasSession: record !== undefined,
            current: this.currentOf(presets, record, sessionId === undefined) ?? defaultPreset,
            pendingAuto: sessionId === undefined && record === undefined && this.pending.permission === 'auto',
            default: defaultPreset,
        };
    }
    getPreset(sessionId) {
        const presets = this.service();
        const record = sessionId === undefined
            ? this.context.currentRecord(this.context.sessionKey())
            : this.context.findRecord(sessionId);
        return this.currentOf(presets, record, sessionId === undefined) ?? this.defaultPreset(presets);
    }
    currentOf(presets, record, allowPending = true) {
        if (record) {
            try {
                return presets.current(record.sessionId);
            }
            catch (err) {
                this.logger.debug(`permission state unavailable: key=${record.sessionKey} ${errorMessage(err)}`);
            }
            return undefined;
        }
        const pending = allowPending ? this.pending.permission : undefined;
        if (pending !== undefined && this.namesOf(presets).includes(pending))
            return pending;
        return undefined;
    }
    /** 读坏时按配置里可作默认的预设无副作用回退；回正写回只在 repairUnreadableDefault 做 */
    defaultPreset(presets = this.service()) {
        try {
            return presets.defaultPreset;
        }
        catch (err) {
            this.logger.debug(`default permission preset unreadable: ${errorMessage(err)}`);
            return this.deploymentDefaultNames(presets)[0];
        }
    }
    /** 建新会话前确认部署默认可读，读坏时回正配置，避免拖住新会话 */
    repairUnreadableDefault() {
        let presets;
        try {
            presets = this.service();
        }
        catch (err) {
            this.logger.debug(`permission presets unavailable: ${errorMessage(err)}`);
            return;
        }
        try {
            void presets.defaultPreset;
        }
        catch (err) {
            const fallback = this.deploymentDefaultNames(presets)[0];
            if (!fallback)
                return;
            this.logger.warn(`default permission preset unreadable, restoring ${fallback}: ${errorMessage(err)}`);
            this.restoreDefault(fallback);
        }
    }
    /** 会话级 auto 与派生的 custom 不能当部署默认 */
    isDeploymentDefault(presets, preset) {
        return this.deploymentDefaultNames(presets).includes(preset);
    }
    restoreDefault(preset) {
        try {
            void this.context
                .settings()
                .update(PERMISSION_SETTINGS_NS, { defaultPreset: preset })
                .catch((err) => {
                this.logger.warn(`default permission restore failed: preset=${preset} ${errorMessage(err)}`);
            });
        }
        catch (err) {
            this.logger.warn(`default permission restore failed: preset=${preset} ${errorMessage(err)}`);
        }
    }
    list() {
        const presets = this.service();
        try {
            return this.namesOf(presets).map((name) => {
                const option = presets.optionOf?.(name);
                return { id: name, name: option?.name, description: option?.description };
            });
        }
        catch (err) {
            this.logger.warn(`list permission presets failed: ${errorMessage(err)}`);
            return [];
        }
    }
    async set(preset, options = {}) {
        const key = this.context.sessionKey();
        const presets = this.service();
        const names = this.namesOf(presets);
        if (!names.includes(preset))
            return { ok: false, reason: 'unknown-preset' };
        const writeDefault = options.writeDefault === true;
        const sessionId = options.sessionId;
        const record = sessionId === undefined
            ? this.context.currentRecord(key)
            : this.context.findRecord(sessionId);
        if (sessionId !== undefined && record === undefined) {
            return { ok: false, reason: 'failed', message: '指定会话未连接' };
        }
        const defaultPreset = this.defaultPreset(presets);
        const current = this.currentOf(presets, record) ?? defaultPreset;
        const currentSame = current === preset;
        const defaultSame = defaultPreset === preset;
        const defaultable = this.isDeploymentDefault(presets, preset);
        const viewOf = (currentAfter, defaultAfter) => ({
            hasSession: record !== undefined,
            current: currentAfter,
            pendingAuto: sessionId === undefined && record === undefined && this.pending.permission === 'auto',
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
                    const message = errorMessage(err);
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
                defaultError = errorMessage(err);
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