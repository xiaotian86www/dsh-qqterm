import { errorMessage } from "../../errors.js";
const DEFAULT_SELECTION_KEY = '@default';
const PRESET_SETTINGS_NS = 'agent-preset-registry';
function toHostSelection(input) {
    if (!input.provider || !input.model)
        return undefined;
    return {
        provider: input.provider,
        model: input.model,
        ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
    };
}
export class SessionModelSettings {
    host;
    logger;
    pendingSession;
    projections;
    ctx;
    constructor(host, logger, pendingSession, projections, ctx) {
        this.host = host;
        this.logger = logger;
        this.pendingSession = pendingSession;
        this.projections = projections;
        this.ctx = ctx;
    }
    getPresetsService() {
        return this.host.agentPresets();
    }
    getSettingsService() {
        return this.host.settings();
    }
    /** 会话内读宿主记录的选择；无会话时先取待定值，再退回核心默认 */
    getEffectiveModel(sessionId) {
        const record = this.ctx.getSessionRecord(sessionId);
        return record ? this.routeOf(record) : (this.pendingSession().model ?? this.host.resolveDefault());
    }
    routeOf(record) {
        const selection = this.hostSelection(record.agent);
        if (selection) {
            return {
                provider: selection.provider,
                model: selection.model,
                ...(selection.reasoningEffort !== undefined
                    ? { reasoningEffort: selection.reasoningEffort }
                    : {}),
            };
        }
        return this.host.resolveDefault();
    }
    /** 当前会话锁定的 preset；未开始时先取待定值，再取部署默认 */
    getEffectivePreset(sessionId) {
        const record = this.ctx.getSessionRecord(sessionId);
        return record ? record.agentPreset : (this.pendingSession().preset ?? this.ctx.defaultPresetId());
    }
    getModelSettings(sessionId) {
        const record = this.ctx.getSessionRecord(sessionId);
        return {
            hasSession: record !== undefined,
            current: this.getEffectiveModel(sessionId),
            default: this.host.resolveDefault(),
        };
    }
    getPresetSettings(sessionId) {
        const record = this.ctx.getSessionRecord(sessionId);
        return {
            hasSession: record !== undefined,
            current: this.getEffectivePreset(sessionId),
            default: this.ctx.defaultPresetId(),
        };
    }
    selectedEffortFor(route, record) {
        if (record)
            return this.selectedEffortOf(this.hostSelection(record.agent), route);
        const pendingEffort = this.pendingSession().effort;
        if (pendingEffort !== undefined)
            return pendingEffort.value;
        if (this.pendingSession().model !== undefined)
            return undefined;
        return this.selectedEffortOf(this.defaultSelection(), route);
    }
    presetsAvailable() {
        try {
            return this.getPresetsService() !== undefined;
        }
        catch (err) {
            this.logger.debug(`presetsAvailable 探测失败: ${errorMessage(err)}`);
            return false;
        }
    }
    async listPresets() {
        const presets = this.getPresetsService();
        if (!presets)
            return [];
        try {
            const list = await presets.list();
            const defaultId = this.ctx.defaultPresetId();
            return list.map((p) => ({
                id: p.id,
                name: p.name,
                description: p.description,
                isDefault: p.isDefault ?? (defaultId !== undefined && p.id === defaultId),
            }));
        }
        catch (err) {
            this.logger.warn(`list presets failed: ${errorMessage(err)}`);
            return [];
        }
    }
    /** 读当前值到写回的整段必须在 serializeSelection 里跑：QQ 侧并发的 /model 与 /reasoning 不能互相覆盖 */
    async setModelOverride(route, options = {}) {
        const key = this.ctx.sessionKey();
        const sessionId = options.sessionId;
        const record = this.ctx.getSessionRecord(sessionId);
        const writeDefault = options.writeDefault === true;
        if (sessionId !== undefined && record === undefined) {
            return { provider: route.provider, model: route.model, reason: 'failed', message: '指定会话未连接' };
        }
        return this.ctx.serializeSelection(record?.sessionId ?? sessionId ?? DEFAULT_SELECTION_KEY, async () => {
            const current = record ? this.routeOf(record) : (this.pendingSession().model ?? this.host.resolveDefault());
            const fallback = this.host.resolveDefault();
            // 只写模型名时命令传空 provider，由当前路由继承；校验与写入都用解析后的目标
            const target = {
                provider: route.provider === '' ? current.provider : route.provider,
                model: route.model,
            };
            const currentSame = current.provider === target.provider && current.model === target.model;
            const defaultSame = fallback.provider === target.provider && fallback.model === target.model;
            const viewOf = (currentRoute, defaultRoute) => ({
                hasSession: record !== undefined,
                current: currentRoute,
                default: defaultRoute,
            });
            if (currentSame && (!writeDefault || defaultSame)) {
                this.logger.debug(`model switch skipped (already current): key=${key} → ${target.provider}/${target.model}`);
                return {
                    ...target,
                    unchanged: true,
                    ...(writeDefault ? { defaultChanged: false } : {}),
                    view: viewOf(current, fallback),
                };
            }
            // 拼错的路由一律不落盘：只校验这次真正要写的目标
            let known;
            try {
                known = await this.host.hasModel(target.provider, target.model);
            }
            catch (err) {
                const message = errorMessage(err);
                this.logger.warn(`model switch failed: key=${key} err=${message}`);
                return { ...target, reason: 'failed', message };
            }
            if (!known) {
                this.logger.debug(`model switch refused (unknown model): key=${key} → ${target.provider}/${target.model}`);
                return { ...target, reason: 'unknown-model' };
            }
            let effortReset = false;
            let currentAfter = current;
            if (!currentSame) {
                if (!record) {
                    this.pendingSession().model = { provider: target.provider, model: target.model };
                    currentAfter = { provider: target.provider, model: target.model };
                    const pendingEffort = this.pendingSession().effort?.value;
                    if (pendingEffort !== undefined && await this.keepEffortFor(target, pendingEffort) === undefined) {
                        delete this.pendingSession().effort;
                        effortReset = true;
                    }
                }
                else {
                    const currentEffort = this.hostSelection(record.agent)?.reasoningEffort;
                    const keepEffort = await this.keepEffortFor(target, currentEffort);
                    if (currentEffort !== undefined && keepEffort === undefined)
                        effortReset = true;
                    const selected = {
                        provider: target.provider,
                        model: target.model,
                        ...(keepEffort !== undefined ? { reasoningEffort: keepEffort } : {}),
                    };
                    try {
                        record.agent.model.select(selected);
                        currentAfter = {
                            provider: target.provider,
                            model: target.model,
                            ...(keepEffort !== undefined ? { reasoningEffort: keepEffort } : {}),
                        };
                    }
                    catch (err) {
                        const message = errorMessage(err);
                        this.logger.warn(`model switch failed: key=${key} err=${message}`);
                        return { ...target, reason: 'failed', message };
                    }
                }
            }
            let defaultChanged = false;
            let defaultError;
            if (writeDefault && !defaultSame) {
                const keepEffort = await this.keepEffortFor(target, this.defaultSelection()?.reasoningEffort);
                try {
                    await this.host.saveDefaultSelection({
                        provider: target.provider,
                        model: target.model,
                        ...(keepEffort !== undefined ? { reasoningEffort: keepEffort } : {}),
                    });
                    // settings.yaml 的 agent-default-model 优先于宿主默认选择：写后重读，
                    // 避免回执报了成功、实际默认模型却没变。
                    const applied = this.host.resolveDefault();
                    if (applied.provider === target.provider && applied.model === target.model) {
                        defaultChanged = true;
                    }
                    else {
                        defaultError = `默认值仍是 ${applied.provider}/${applied.model}`;
                        this.logger.warn(`default model switch not applied: key=${key} → ${applied.provider}/${applied.model}`);
                    }
                }
                catch (err) {
                    defaultError = errorMessage(err);
                    this.logger.warn(`default model switch failed: key=${key} err=${defaultError}`);
                }
            }
            this.logger.info(`model switched: key=${key} → ${target.provider}/${target.model}`);
            return {
                ...target,
                ...(currentSame ? { unchanged: true } : {}),
                ...(defaultChanged ? { defaultChanged: true } : {}),
                ...(defaultError !== undefined ? { defaultError } : {}),
                ...(effortReset ? { effortReset: true } : {}),
                view: viewOf(currentAfter, writeDefault && defaultChanged
                    ? { provider: target.provider, model: target.model }
                    : fallback),
            };
        });
    }
    /**
     * 换模型时把当前的思考强度一起带过去（Web 端也传整份选择）。
     *
     * 目标模型不支持的档位丢弃，交给它的默认值；直接不传 effort 会被宿主当成
     * 「模型默认」，等于把用户选的档位清掉。
     */
    async keepEffortFor(route, effort) {
        if (effort === undefined)
            return undefined;
        const reasoning = await this.host.reasoningInfo(route);
        return reasoning?.efforts.some((option) => option.id === effort) ? effort : undefined;
    }
    /** 只读宿主状态，不维护第二份偏好；宿主拿不到元数据时 options 为 undefined */
    async getEffortView(sessionId) {
        const record = this.ctx.getSessionRecord(sessionId);
        const route = record ? this.routeOf(record) : (this.pendingSession().model ?? this.host.resolveDefault());
        return this.effortViewOf(route, this.selectedEffortFor(route, record));
    }
    async getEffortSettings(sessionId) {
        const record = this.ctx.getSessionRecord(sessionId);
        const currentRoute = record ? this.routeOf(record) : (this.pendingSession().model ?? this.host.resolveDefault());
        const currentView = await this.effortViewOf(currentRoute, this.selectedEffortFor(currentRoute, record));
        const defaultRoute = this.host.resolveDefault();
        const defaultView = await this.effortViewOf(defaultRoute, this.selectedEffortOf(this.defaultSelection(), defaultRoute));
        return {
            hasSession: record !== undefined,
            ...(currentView.options ? { options: currentView.options } : {}),
            ...(currentView.current ? { current: currentView.current } : {}),
            currentDefaulted: currentView.defaulted,
            ...(defaultView.current ? { default: defaultView.current } : {}),
            defaultDefaulted: defaultView.defaulted,
        };
    }
    async effortViewOf(route, selectedEffort) {
        const reasoning = await this.host.reasoningInfo(route);
        if (!reasoning || reasoning.efforts.length === 0)
            return { defaulted: true };
        const chosen = selectedEffort === undefined
            ? undefined
            : reasoning.efforts.find((option) => option.id === selectedEffort);
        const current = chosen ?? this.modelDefault(reasoning);
        return {
            options: reasoning.efforts,
            ...(current ? { current } : {}),
            defaulted: chosen === undefined,
        };
    }
    async selectEffort(effort, options = {}) {
        const key = this.ctx.sessionKey();
        const sessionId = options.sessionId;
        const record = this.ctx.getSessionRecord(sessionId);
        const writeDefault = options.writeDefault === true;
        if (sessionId !== undefined && record === undefined) {
            return { ok: false, reason: 'failed', message: '指定会话未连接' };
        }
        return this.ctx.serializeSelection(record?.sessionId ?? sessionId ?? DEFAULT_SELECTION_KEY, async () => {
            const currentRoute = record ? this.routeOf(record) : (this.pendingSession().model ?? this.host.resolveDefault());
            const reasoning = await this.host.reasoningInfo(currentRoute);
            if (!reasoning || reasoning.efforts.length === 0)
                return { ok: false, reason: 'unsupported' };
            const effortOptions = reasoning.efforts;
            const target = effort === undefined
                ? undefined
                : effortOptions.find((option) => option.id === effort);
            if (effort !== undefined && target === undefined) {
                return { ok: false, reason: 'unknown-effort', options: effortOptions };
            }
            const currentSelected = this.selectedEffortFor(currentRoute, record);
            const modelDefault = this.modelDefault(reasoning);
            // 未显式选择时「选中模型默认档位」不产生变化，不写当前值
            const sameAsCurrent = target?.id === currentSelected
                || (target !== undefined && currentSelected === undefined && target.id === modelDefault?.id)
                || (target === undefined && currentSelected === undefined);
            const defaultRoute = this.host.resolveDefault();
            const defaultReasoning = await this.host.reasoningInfo(defaultRoute);
            const defaultSelected = this.selectedEffortOf(this.defaultSelection(), defaultRoute);
            const defaultModelDefault = defaultReasoning ? this.modelDefault(defaultReasoning) : undefined;
            const defaultSame = (effort === undefined && defaultSelected === undefined)
                || (target !== undefined && target.id === defaultSelected)
                || (target !== undefined && defaultSelected === undefined && target.id === defaultModelDefault?.id);
            const viewOf = (selected, defaultSel, defaultReason) => {
                const chosen = selected === undefined
                    ? undefined
                    : effortOptions.find((option) => option.id === selected);
                const current = chosen ?? modelDefault;
                const defaultOptions = defaultReason?.efforts ?? [];
                const defaultChosen = defaultSel === undefined
                    ? undefined
                    : defaultOptions.find((option) => option.id === defaultSel);
                const defaultEffort = defaultReason && defaultOptions.length > 0
                    ? (defaultChosen ?? this.modelDefault(defaultReason))
                    : undefined;
                return {
                    hasSession: record !== undefined,
                    options: effortOptions,
                    ...(current ? { current } : {}),
                    currentDefaulted: chosen === undefined,
                    ...(defaultEffort ? { default: defaultEffort } : {}),
                    defaultDefaulted: defaultChosen === undefined,
                };
            };
            if (sameAsCurrent && (!writeDefault || defaultSame)) {
                this.logger.debug(`reasoning effort skipped (already current): key=${key} → ${target?.id ?? 'model default'}`);
                const shown = target ?? (currentSelected !== undefined
                    ? effortOptions.find((option) => option.id === currentSelected)
                    : modelDefault);
                return {
                    ok: true,
                    ...(shown ? { effort: shown.id } : {}),
                    unchanged: true,
                    view: viewOf(currentSelected, defaultSelected, defaultReasoning),
                };
            }
            // 默认值先校验：默认模型不支持该档位时整次失败，当前值也不动（原子）
            if (writeDefault && !defaultSame && effort !== undefined
                && !defaultReasoning?.efforts.some((option) => option.id === effort)) {
                return { ok: false, reason: 'default-unsupported', options: effortOptions };
            }
            if (!sameAsCurrent) {
                if (!record) {
                    this.pendingSession().effort = { value: effort };
                }
                else {
                    try {
                        record.agent.model.select({
                            provider: currentRoute.provider,
                            model: currentRoute.model,
                            ...(effort !== undefined ? { reasoningEffort: effort } : {}),
                        });
                    }
                    catch (err) {
                        const message = errorMessage(err);
                        this.logger.warn(`reasoning effort switch failed: ${message}`);
                        return { ok: false, reason: 'failed', message };
                    }
                }
            }
            let defaultChanged = false;
            let defaultError;
            if (writeDefault && !defaultSame) {
                try {
                    await this.host.saveDefaultSelection({
                        provider: defaultRoute.provider,
                        model: defaultRoute.model,
                        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
                    });
                    // 写后重读宿主现状：保存没有落地（例如被部署配置覆盖）时不报成功。
                    const appliedEffort = this.selectedEffortOf(this.defaultSelection(), this.host.resolveDefault());
                    const applied = effort === undefined ? appliedEffort === undefined : appliedEffort === effort;
                    if (applied) {
                        defaultChanged = true;
                    }
                    else {
                        defaultError = appliedEffort === undefined ? '默认值仍是模型默认' : `默认值仍是 ${appliedEffort}`;
                        this.logger.warn(`default reasoning effort switch not applied: ${appliedEffort ?? 'model default'}`);
                    }
                }
                catch (err) {
                    defaultError = errorMessage(err);
                    this.logger.warn(`default reasoning effort switch failed: ${defaultError}`);
                }
            }
            const display = target ?? modelDefault;
            this.logger.info(`reasoning effort switched: key=${key} → ${display?.id ?? 'model default'}`);
            return {
                ok: true,
                ...(display ? { effort: display.id } : {}),
                ...(sameAsCurrent ? { unchanged: true } : {}),
                ...(defaultChanged ? { defaultChanged: true } : {}),
                ...(defaultError !== undefined ? { defaultError } : {}),
                view: viewOf(sameAsCurrent ? currentSelected : effort, writeDefault && defaultChanged ? effort : defaultSelected, defaultReasoning),
            };
        });
    }
    /** 会话当前选择：待生效选择 → 最近请求头（排除适配器默认档位）→ 上次使用 → 部署默认选择 */
    hostSelection(agent) {
        if (agent) {
            const state = this.selectionState(agent);
            if (state?.pending)
                return toHostSelection(state.pending);
            const header = this.requestHeader(agent);
            if (header?.config?.provider && header.config.model) {
                const effort = header.adapterDefaults?.reasoningEffort === true
                    ? undefined
                    : header.config.reasoningEffort;
                return {
                    provider: header.config.provider,
                    model: header.config.model,
                    ...(effort !== undefined ? { reasoningEffort: String(effort) } : {}),
                };
            }
            if (state?.lastUsed)
                return toHostSelection(state.lastUsed);
        }
        return this.defaultSelection();
    }
    selectionState(agent) {
        try {
            const state = this.projections().projection(agent.id, 'modelSelection');
            return state ?? undefined;
        }
        catch (err) {
            this.logger.debug(`modelSelection projection unavailable: ${errorMessage(err)}`);
            return undefined;
        }
    }
    requestHeader(agent) {
        try {
            return agent.session.requestHeader?.();
        }
        catch {
            return undefined;
        }
    }
    defaultSelection() {
        const selection = this.host.defaultSelection();
        return selection?.provider && selection.model ? toHostSelection(selection) : undefined;
    }
    /** 档位只在选择的路由与当前路由一致时有效 */
    selectedEffortOf(selection, route) {
        if (!selection)
            return undefined;
        if (selection.provider !== route.provider || selection.model !== route.model)
            return undefined;
        return selection.reasoningEffort;
    }
    modelDefault(reasoning) {
        if (reasoning.defaultEffort !== undefined) {
            const hit = reasoning.efforts.find((option) => option.id === reasoning.defaultEffort);
            if (hit)
                return hit;
        }
        return reasoning.efforts[0];
    }
    /** 传响应式 getter 而非快照：未选过模型的会话要一直跟随核心默认值；记录过 model/selection 后宿主优先用会话自己的选择 */
    agentOptionsFor() {
        const fallback = () => this.host.resolveDefault();
        const current = () => this.defaultSelection();
        return {
            get provider() {
                return current()?.provider ?? fallback().provider;
            },
            get model() {
                return current()?.model ?? fallback().model;
            },
            get reasoningEffort() {
                return current()?.reasoningEffort;
            },
        };
    }
    async setPresetOverride(presetId, options = {}) {
        const key = this.ctx.sessionKey();
        const presets = this.getPresetsService();
        if (!presets)
            return { ok: false, reason: 'unavailable' };
        let resolved;
        try {
            resolved = await presets.resolve(presetId);
        }
        catch (err) {
            return { ok: false, reason: 'unknown-preset', message: errorMessage(err) };
        }
        if (resolved.broken !== undefined) {
            return { ok: false, reason: 'broken', message: resolved.broken };
        }
        const targetId = resolved.id;
        const writeDefault = options.writeDefault === true;
        const sessionId = options.sessionId;
        const record = sessionId === undefined
            ? this.ctx.currentRecord(key)
            : this.ctx.getSessionRecord(sessionId);
        if (sessionId !== undefined && record === undefined) {
            return { ok: false, reason: 'failed', message: '指定会话未连接' };
        }
        // preset 是会话创建参数：运行中的会话不能改，必须先明确改默认值
        if (record && !writeDefault) {
            this.logger.debug(`preset switch refused (session immutable): key=${key} → ${targetId}`);
            return { ok: false, reason: 'session-immutable' };
        }
        const current = record ? record.agentPreset : (this.pendingSession().preset ?? this.ctx.defaultPresetId());
        const fallback = this.ctx.defaultPresetId();
        const currentSame = current === targetId;
        const defaultSame = fallback === targetId;
        if (currentSame && (!writeDefault || defaultSame)) {
            this.logger.debug(`preset switch skipped (already current): key=${key} → ${targetId}`);
            return { ok: true, presetId: targetId, unchanged: true };
        }
        if (!record && !currentSame) {
            this.pendingSession().preset = targetId;
        }
        let defaultChanged = false;
        let defaultError;
        if (writeDefault && !defaultSame) {
            try {
                await this.getSettingsService().update(PRESET_SETTINGS_NS, { selectedDefault: targetId });
                defaultChanged = true;
            }
            catch (err) {
                defaultError = errorMessage(err);
                this.logger.warn(`preset switch failed: key=${key} → ${targetId} err=${defaultError}`);
            }
        }
        this.logger.info(`preset set: key=${key} → ${targetId}`);
        return {
            ok: true,
            presetId: targetId,
            ...(defaultChanged ? { defaultChanged: true } : {}),
            ...(defaultError !== undefined ? { defaultError } : {}),
        };
    }
}
//# sourceMappingURL=session-model-settings.js.map