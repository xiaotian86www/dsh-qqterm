import { errorMessage } from "../../errors.js";
/** 错误文案（日志用） */
function errorText(err) {
    return errorMessage(err);
}
const DEFAULT_SELECTION_KEY = '@default';
const PRESET_SETTINGS_NS = 'agent-preset-registry';
/** projection / 请求头产物统一成 HostSelection */
function toHostSelection(input) {
    if (!input.provider || !input.model)
        return undefined;
    return {
        provider: input.provider,
        model: input.model,
        ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
    };
}
/** 模型 / 思考强度 / preset 的读写与宿主投影；不持有会话记录 */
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
    /**
     * 当前会话的生效模型：会话自己记录的选择 → 核心默认值
     *
     * 选择由宿主记录在会话日志的 `model/selection` 事件里（Web 端切模型走同一条），
     * 插件不再另存一份；没有活跃会话时显示核心默认值。
     */
    getEffectiveModel(sessionId) {
        const record = this.ctx.getSessionRecord(sessionId);
        return record ? this.routeOf(record) : (this.pendingSession().model ?? this.host.resolveDefault());
    }
    /** 某个会话实际生效的路由（宿主选择 → 默认链） */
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
    /**
     * 当前会话的 preset（已开始的会话取它锁定的值，未开始的取部署默认值）
     */
    getEffectivePreset(sessionId) {
        const record = this.ctx.getSessionRecord(sessionId);
        return record ? record.agentPreset : (this.pendingSession().preset ?? this.ctx.defaultPresetId());
    }
    /** 模型当前/默认两行视图 */
    getModelSettings() {
        const record = this.ctx.getSessionRecord();
        return {
            hasSession: record !== undefined,
            current: this.getEffectiveModel(),
            default: this.host.resolveDefault(),
        };
    }
    /** preset 当前/默认两行视图 */
    getPresetSettings() {
        const record = this.ctx.getSessionRecord();
        return {
            hasSession: record !== undefined,
            current: this.getEffectivePreset(),
            default: this.ctx.defaultPresetId(),
        };
    }
    /** 当前路由的显式档位：无会话时先看待定，再看部署默认选择 */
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
    /**
     * 部署里有没有 agentPresets 服务（/preset 每次现查：没有就按未知指令处理）
     */
    presetsAvailable() {
        // 与 canMutateQueue 同一来源：每次现查，不在构造期固化缺失。
        try {
            return this.getPresetsService() !== undefined;
        }
        catch (err) {
            this.logger.debug(`presetsAvailable 探测失败: ${errorMessage(err)}`);
            return false;
        }
    }
    /**
     * 列出所有可用 preset（/preset 命令用）
     */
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
    /**
     * 切换模型
     *
     * 有活跃会话时把选择写进这个会话的 `model/selection`（宿主 dsh-agent 的
     * `agent.model.select`，与 Web 端切模型落的是同一条事件）：下一轮生效，会话
     * 历史不重建、插件不另存偏好。没有活跃会话时记成待定值。
     * 带 `--default` 才同时写部署默认值；settings.yaml 固定默认模型时以实际生效值为准。
     *
     * 整段「读当前值 → 校验 → 写回」在 `serializeSelection` 里跑：QQ 侧并发的
     * `/model` 与 `/reasoning` 不能互相覆盖。Web 端同时改同一个会话不在这里处理。
     */
    async setModelOverride(route, options = {}) {
        const key = this.ctx.sessionKey();
        const record = this.ctx.getSessionRecord();
        const writeDefault = options.writeDefault === true;
        return this.ctx.serializeSelection(record?.sessionId ?? DEFAULT_SELECTION_KEY, async () => {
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
            // 当前值与默认值各自判重：只改一个目标时，另一个即使已经相等也不写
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
            // 1. 当前值：有会话写进会话，没有会话记成待定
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
            // 2. 默认值：只有显式 --default 才写；写失败不回滚当前值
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
    /**
     * 当前会话的思考强度视图（/reasoning、/model、/status 用）
     *
     * 只读宿主状态：会话自己的选择（projection 的 pending / 最近请求头）→
     * 部署默认选择 → 模型默认值。这里不维护第二份偏好。
     * 宿主拿不到元数据时 options 为 undefined：命令据此显示「不支持」。
     */
    async getEffortView(sessionId) {
        const record = this.ctx.getSessionRecord(sessionId);
        const route = record ? this.routeOf(record) : (this.pendingSession().model ?? this.host.resolveDefault());
        return this.effortViewOf(route, this.selectedEffortFor(route, record));
    }
    /** 思考强度当前/默认两行视图 */
    async getEffortSettings() {
        const record = this.ctx.getSessionRecord();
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
    /** 按路由与显式档位拼思考强度视图 */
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
    /**
     * 切换思考强度
     *
     * 写进当前会话的 `model/selection`（`agent.model.select`）：下一轮生效，
     * `effort` 为 undefined 表示恢复模型默认值。没有活跃会话时记成待定值。
     * 带 `--default` 才同时写部署默认值；与 `/model` 共用 `serializeSelection`，
     * 同一会话的选择写入不交错。
     */
    async selectEffort(effort, options = {}) {
        const key = this.ctx.sessionKey();
        const record = this.ctx.getSessionRecord();
        const writeDefault = options.writeDefault === true;
        return this.ctx.serializeSelection(record?.sessionId ?? DEFAULT_SELECTION_KEY, async () => {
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
            // 1. 当前值：有会话写进会话，没有会话记成待定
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
            // 2. 默认值：只有显式 --default 才写；失败不回滚当前值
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
    /**
     * 会话当前选择：projection 待生效的选择 → 最近请求头（排除 adapter 默认）
     * → 部署默认选择。都没有时返回 undefined。
     */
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
    /** 宿主的 modelSelection projection（未注册时返回 undefined） */
    selectionState(agent) {
        try {
            const state = this.projections().stateOf(agent.id, 'modelSelection');
            return state ?? undefined;
        }
        catch (err) {
            this.logger.debug(`modelSelection projection unavailable: ${errorMessage(err)}`);
            return undefined;
        }
    }
    /** 宿主最近一次请求头 */
    requestHeader(agent) {
        try {
            return agent.session.requestHeader?.();
        }
        catch {
            return undefined;
        }
    }
    /** 部署默认选择（宿主 agentDefaultModel 的当前选择） */
    defaultSelection() {
        const selection = this.host.defaultSelection();
        return selection?.provider && selection.model ? toHostSelection(selection) : undefined;
    }
    /** 宿主选择里的档位，只有选择的就是当前路由时才算数 */
    selectedEffortOf(selection, route) {
        if (!selection)
            return undefined;
        if (selection.provider !== route.provider || selection.model !== route.model)
            return undefined;
        return selection.reasoningEffort;
    }
    /** 模型默认档位：defaultEffort，没有时用第一项 */
    modelDefault(reasoning) {
        if (reasoning.defaultEffort !== undefined) {
            const hit = reasoning.efforts.find((option) => option.id === reasoning.defaultEffort);
            if (hit)
                return hit;
        }
        return reasoning.efforts[0];
    }
    /**
     * create / resume 的 agentOptions
     *
     * 与宿主核心一致：传响应式 getter，读 agentDefaultModel 的当前选择。会话一旦
     * 记录过 `model/selection`，宿主优先用会话自己的选择；getter 只在「这个会话
     * 还没选过模型」时生效，新会话因此始终跟随核心默认值。
     */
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
    /**
     * 切换部署默认 preset
     *
     * preset 决定新建会话的工具集与提示词，由核心 agent-preset-registry 持有：
     * 这里写它的 `selectedDefault`（与设置页「设为默认」同一个入口），之后新建的
     * 会话用它；已经开始的会话保持自己的值。插件不落盘 preset；待定值只活在内存里，接上会话即清。
     */
    async setPresetOverride(presetId, options = {}) {
        const key = this.ctx.sessionKey();
        // 部署里没有注册表（base / headless / 自组 profile）：没有可切换的 preset
        const presets = this.getPresetsService();
        if (!presets)
            return { ok: false, reason: 'unavailable' };
        // 1. 校验 preset 存在 + 可加载（broken 拒绝）
        let resolved;
        try {
            resolved = await presets.resolve(presetId);
        }
        catch (err) {
            return { ok: false, reason: 'unknown-preset', message: errorText(err) };
        }
        if (resolved.broken !== undefined) {
            return { ok: false, reason: 'broken', message: resolved.broken };
        }
        const targetId = resolved.id;
        const writeDefault = options.writeDefault === true;
        const record = this.ctx.currentRecord(key);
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
        // 2. 当前值：只有新会话（没有运行中的会话）才有待定值
        if (!record && !currentSame) {
            this.pendingSession().preset = targetId;
        }
        // 3. 默认值：只有显式 --default 才写；失败不回滚待定值
        let defaultChanged = false;
        let defaultError;
        if (writeDefault && !defaultSame) {
            try {
                await this.getSettingsService().update(PRESET_SETTINGS_NS, { selectedDefault: targetId });
                defaultChanged = true;
            }
            catch (err) {
                defaultError = errorText(err);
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