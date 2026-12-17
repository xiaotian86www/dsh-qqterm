/**
 * SessionManager — 管理聊天会话 → dsh Agent 的映射和生命周期
 *
 * 聊天会话只有一个，key 固定为 `qqterm:${appId}:chat`：任何 QQ 私聊窗口续写、
 * 看到的都是同一个聊天会话。后台会话（宿主里的 session）仍是多份，
 * `/sessions` 列出、`/sessions resume` 切换、`/new` 新开。
 *
 * 运行期维护两份内存索引：
 *   - `records: Map<sessionId, SessionRecord>`：QQ 已经获取的会话（普通消息 /
 *     `/sessions resume` / `/to` 实际拿到 agent 的那些），所有已获取会话的
 *     输出、提问、审批都会回到 QQ；
 *   - `currentByKey: Map<chatKey, sessionId>`：每个聊天当前接的是哪个会话。
 * 已获取集合与列表无关：`/sessions` 直接读宿主侧全部会话，不另存名册；
 * 重启后只按指针恢复 current。
 *
 * sessionKey → sessionId 的映射存于 prefs（`model-prefs.json`），新会话 id 由
 * `mintSessionId()` 铸造（`session-` + UUID，与宿主一致）。没有映射即视为全新会话，按聊天保存的
 * 会话与偏好不参与恢复。
 *
 * 支持 agent-presets 系统：通过 setup hook 在 create/resume 时
 * 挂载 preset（工具集、prompt sections 等），实现场景化配置。
 */
import { matchSessionTarget, mintSessionId, targetIdCandidate } from "./session-id.js";
import { PrefsStore } from "./prefs-store.js";
import { mainRepositoryRoot, WORKTREE_NOT_REPO_REASON, WORKTREE_TIMEOUT_MS, WorktreeError, worktreeFailureText, worktreeSourceRoot, } from "./worktree.js";
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { resolveAgentCwd } from "../shared/dirs.js";
import { sessionTitleOf } from "../session-source.js";
import { errorMessage } from "../shared/utils.js";
/** 没有活跃会话时，部署默认选择用的串行化键 */
const DEFAULT_SELECTION_KEY = '@default';
/** agent preset 默认值所在的配置条目（与设置页写的是同一个 namespace） */
const PRESET_SETTINGS_NS = 'agent-preset-registry';
/** 权限预设默认值所在的配置条目（与设置页写的是同一个 namespace） */
const PERMISSION_SETTINGS_NS = 'permission';
/** 会话页「生成中发送」设置的命名空间与字段（宿主 ui-conversation） */
const BUSY_ENTER_SETTINGS_NS = 'ui-conversation';
const BUSY_ENTER_FIELD = 'busyEnter';
/** 复刻宿主 latestCompletedPrefixBoundary：最后一个 turn/end 起到下一 turn 开始前的边界 */
export function latestCompletedPrefixBoundary(events) {
    const list = events;
    let lastTurnEndSeq;
    for (let i = list.length - 1; i >= 0; i -= 1) {
        const candidate = list[i];
        if (candidate?.type === 'turn/end') {
            lastTurnEndSeq = candidate.seq;
            break;
        }
    }
    if (lastTurnEndSeq === undefined)
        return undefined;
    let boundary = lastTurnEndSeq;
    for (const next of list.slice(boundary + 1)) {
        if (next.type === 'turn/start'
            || (next.type === 'user/message' && next.surfaceOp === 'append')
            || next.type === 'agent/inbox/spliced')
            break;
        if (next.seq !== undefined)
            boundary = next.seq;
    }
    return boundary;
}
/** projection / 请求头产物统一成 HostSelection */
function toHostSelection(input) {
    if (!input.provider || !input.model)
        return undefined;
    return {
        provider: input.provider,
        model: input.model,
        ...(input.reasoningEffort !== undefined ? { reasoningEffort: String(input.reasoningEffort) } : {}),
    };
}
/**
 * 一个会话名下正在生成的子会话数（含隔代）。
 *
 * 只扫进程内存活的 agent：运行中的子会话必然还活着，读会话头的父子关系就能
 * 向上找到祖先，不必为一次 /status 把宿主全部持久化会话再列一遍。
 */
function runningDescendantCount(rootId, agents) {
    let count = 0;
    for (const agent of agents.list()) {
        if (agent.status !== 'running')
            continue;
        const visited = new Set([agent.id]);
        let header = agent.session.header;
        while (header?.origin === 'subagent' && header.parentSession !== undefined) {
            const parentId = header.parentSession;
            if (parentId === rootId) {
                count += 1;
                break;
            }
            if (visited.has(parentId))
                break;
            visited.add(parentId);
            header = agents.get(parentId)?.session.header;
        }
    }
    return count;
}
export class SessionManager {
    /** 已获取集合：sessionId → 记录（普通消息 / resume / /to 实际拿到 agent 的） */
    records = new Map();
    /** 每个聊天当前接的会话：chatKey → sessionId；无会话就是没有这一项 */
    currentByKey = new Map();
    /**
     * 同 key 正在进行的 getOrCreate（singleflight）。
     *
     * 命令与待答回答不进入普通提示词的合并队列，可能与普通消息并发进入；
     * 同 key 并发进入会各自 resume/create，产出两个 agent，
     * 后写入 records 的覆盖前者且前者无人 dispose（泄漏）。
     */
    inflight = new Map();
    /**
     * 选择写入的串行化链：sessionId（或部署默认值键）→ 上一次写入的完成信号。
     *
     * `/model` 与 `/reasoning` 都是「读当前选择 → 拼新选择 → 写回」，并发进入会
     * 用旧值覆盖对方。只串 QQ 渠道自己的写入；Web 端并发改同一个会话不在链上。
     */
    selectionChains = new Map();
    /**
     * 当前这个聊天的工作目录（内存态，唯一读写来源）。
     *
     * 只记下一会话的落点（工作区目录）：建会话、切换会话、`/new --dir <工作区>` 写它；
     * 运行期 `cd` 不写（那是会话的运行目录，宿主记在会话里、重启回放恢复）。
     * 构造时优先读回上次记下的目录，没有或已不存在才取宿主默认工作区；读取不回退。
     */
    chatDir;
    /**
     * 下一个新建会话的参数：`/worktree` / `/team`（及 `/new -w` / `-t`）的开关，
     * 加上无会话时按下的模型 / 思考强度 / preset / 权限。
     *
     * 两类都在建会话时消费：当前值型接到会话（`setCurrent`）才清，开关型在
     * 下一个新会话建好时复位（后台会话不走 `setCurrent`，建好后自己复位）。
     * `/new`、`/clear` 都不清。内存态，重启即丢。
     */
    pendingSession = { worktree: false, team: false };
    modelResolver;
    prefs;
    host;
    agents;
    config;
    logger;
    /** 交互通道只经这个依赖暴露给会话层；会话不直接持有通道对象 */
    interactions;
    /** `/to #id --` 空文本进入的「下一条消息作为回答」模式 */
    answerTarget;
    constructor(host, modelResolver, agents, config, logger, interactions) {
        this.interactions = interactions;
        this.agents = agents;
        this.config = config;
        this.logger = logger;
        this.host = host;
        this.modelResolver = modelResolver;
        this.prefs = new PrefsStore(config.debug ? (msg) => this.logger.debug(msg) : undefined, { onError: (msg) => this.logger.warn(`qqterm: ${msg}`) });
        this.chatDir = this.host.defaultWorkspacePath() ?? resolveAgentCwd(undefined);
        this.logger.info(`host adapter capabilities: ${this.host.capabilities.join(', ')}`);
        // 启动时优先用上次记下的工作目录；目录已不存在才退回默认值。
        // 读回时归一到主仓库根（工作树路径也按同一规则处理）
        const savedDir = this.prefs.getDirectory(this.sessionKey());
        if (savedDir !== undefined && isDirectory(savedDir)) {
            this.chatDir = this.workspaceDirOf(savedDir);
            // 归一到主仓库根后顺手刷新磁盘镜像，避免两边不一致
            if (this.chatDir !== savedDir)
                this.prefs.setDirectory(this.sessionKey(), this.chatDir);
        }
        this.registerAgentDisposed();
        this.registerSessionArchived();
    }
    /**
     * 监听宿主的 `agent/disposed`：agent 被 Web/TUI 或宿主自己关掉时，
     * 把它从已获取集合里摘掉，后续事件不再转发、也不再向死 agent 发 prompt。
     *
     * 事件按 agent 作用域派发，根作用域监听器必须带 `global` 才能收到。
     */
    registerAgentDisposed() {
        this.host.onAgentDisposed((payload) => {
            const agent = payload?.agent;
            if (!agent)
                return;
            const record = this.records.get(agent.id);
            if (!record || record.agent !== agent)
                return;
            this.records.delete(agent.id);
            this.selectionChains.delete(agent.id);
            this.cancelPendingFor(agent.id);
            this.logger.info(`acquired session disposed externally: sessionId=${agent.id}`);
        });
    }
    /**
     * 监听宿主的 `workspace/session-archived`：会话被 Web 侧栏或另一个 bot 归档时，
     * 把指向它的指针清掉。否则指针悬空，`/status` 仍说它是当前会话，下一条消息却
     * 会被宿主的归档闸门拒绝。
     *
     * 派发发生在 workspace 注册表的写队列里，且宿主会 await 监听器：这里只做同步
     * 清理，agent 的 dispose 交给后台跑完，不占着队列等 I/O。
     */
    registerSessionArchived() {
        this.host.onSessionArchived((sessionId) => {
            void this.handleSessionArchived(sessionId).catch((err) => {
                this.logger.warn(`session archive follow-up failed: id=${sessionId} ${errorText(err)}`);
            });
        });
    }
    /**
     * agentPresets 服务（可选，不在 inject 里）
     *
     * 部署里可能没有 agent-preset-registry（base / headless / 自组 profile）。
     * 由适配层走 `ctx.get` 软读：不在 inject 里时属性访问会直接抛
     * `cannot get property "agentPresets" without inject`，可选链兜不住。
     * 取不到时 /preset 整条不注册，新建 / 恢复的会话不挂 preset，走宿主默认组合。
     */
    getPresetsService() {
        return this.host.agentPresets();
    }
    /**
     * settings 服务（已加入 inject）：写核心默认 preset 的唯一入口
     */
    getSettingsService() {
        return this.host.settings();
    }
    /**
     * 部署默认 preset（新建会话用它）
     *
     * 由核心 agent-preset-registry 的配置持有（`selectedDefault ?? default`），
     * 插件只读不存。
     */
    defaultPresetId() {
        try {
            return this.getPresetsService()?.defaultId;
        }
        catch (err) {
            this.logger.debug(`default preset unavailable: ${errorText(err)}`);
            return undefined;
        }
    }
    /**
     * 从 session 持久化 header 读 session 当初的 preset（started 锁定语义）。
     * 读不到（服务缺失 / session 不存在 / 未记录 agentPreset）返回 undefined。
     */
    async resolvePersistedPreset(sessionId) {
        return (await this.host.sessionHeader(sessionId))?.agentPreset;
    }
    // ── 模型相关（委托给 ModelResolver） ──
    /**
     * 当前会话的生效模型：会话自己记录的选择 → 核心默认值
     *
     * 选择由宿主记录在会话日志的 `model/selection` 事件里（Web 端切模型走同一条），
     * 插件不再另存一份；没有活跃会话时显示核心默认值。
     */
    getEffectiveModel(sessionId) {
        const record = this.getSessionRecord(sessionId);
        return record ? this.routeOf(record) : (this.pendingSession.model ?? this.modelResolver.resolveDefault());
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
        return this.modelResolver.resolveDefault();
    }
    /**
     * 当前会话的 preset（已开始的会话取它锁定的值，未开始的取部署默认值）
     */
    getEffectivePreset(sessionId) {
        const record = this.getSessionRecord(sessionId);
        return record ? record.agentPreset : (this.pendingSession.preset ?? this.defaultPresetId());
    }
    /** 模型当前/默认两行视图 */
    getModelSettings() {
        const record = this.getSessionRecord();
        return {
            hasSession: record !== undefined,
            current: this.getEffectiveModel(),
            default: this.modelResolver.resolveDefault(),
        };
    }
    /** preset 当前/默认两行视图 */
    getPresetSettings() {
        const record = this.getSessionRecord();
        return {
            hasSession: record !== undefined,
            current: this.getEffectivePreset(),
            default: this.defaultPresetId(),
        };
    }
    /** 权限预设当前/默认两行视图 */
    getPermissionSettings() {
        const record = this.currentRecord();
        const presets = this.getPermissionPresetsService();
        const defaultPreset = this.getDefaultPermissionPreset(presets);
        return {
            hasSession: record !== undefined,
            current: this.currentPermissionPreset(presets, record) ?? defaultPreset,
            pendingAuto: record === undefined && this.pendingSession.permission === 'auto',
            default: defaultPreset,
        };
    }
    /** 工作树当前/默认视图：有会话取会话，没有会话取下一条消息的待定值 */
    getWorktreeSettings() {
        const record = this.getSessionRecord();
        return {
            hasSession: record !== undefined,
            current: record === undefined
                ? this.pendingSession.worktree
                : this.worktreeOf() !== undefined,
        };
    }
    /** 团队模式当前/默认视图：有会话读会话投影，没有会话取下一条消息的待定值 */
    getTeamSettings() {
        const record = this.getSessionRecord();
        return {
            hasSession: record !== undefined,
            current: record === undefined
                ? this.pendingSession.team
                : this.teamEnabled() === true,
        };
    }
    /** 当前路由的显式档位：无会话时先看待定，再看部署默认选择 */
    selectedEffortFor(route, record) {
        if (record)
            return this.selectedEffortOf(this.hostSelection(record.agent), route);
        if (this.pendingSession.effort !== undefined)
            return this.pendingSession.effort.value;
        if (this.pendingSession.model !== undefined)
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
     * 部署里有没有 worktrees 服务（决定 `/new --worktree` 认不认这个参数：没有就按
     * 未知参数处理，不解释部署差异）
     */
    worktreesAvailable() {
        return this.host.worktrees() !== undefined;
    }
    /**
     * 建树预检：目录不在任何 Git 仓库里时不算可建树。
     *
     * 判定与建会话同一处（`mainRepositoryRoot`），只是把拒绝提前到命令上：这样
     * `-w` 的意图不会被留下，下一条消息不必再撞一次。
     */
    worktreeAvailableAt(directory) {
        if (!this.worktreesAvailable())
            return true;
        return mainRepositoryRoot(directory) !== undefined;
    }
    /**
     * 部署里有没有 agentTeams 服务（决定 `/new --team` 认不认这个参数：没有就按
     * 未知参数处理，不解释部署差异）
     */
    teamsAvailable() {
        return this.host.agentTeams() !== undefined;
    }
    /**
     * `/worktree` 与 `/new -w` 共用：下一个新建会话开在独立工作树里。
     *
     * 只是内存里的开关，基线在创建那一刻才读（chatDir 的 HEAD），所以设完之后
     * 再切目录、切分支都按最终目录算。建会话时消费，默认关，不落盘，重启即丢。
     */
    pendingWorktreeEnabled() {
        return this.pendingSession.worktree;
    }
    setPendingWorktree(enabled) {
        this.pendingSession.worktree = enabled;
    }
    /** `/team` 与 `/new -t` 共用：下一个新建会话开团队模式 */
    pendingTeamEnabled() {
        return this.pendingSession.team;
    }
    setPendingTeam(enabled) {
        this.pendingSession.team = enabled;
    }
    /**
     * 把无会话时设置的待定当前值落到刚建好的会话上。
     *
     * 模型 / 思考强度 / 权限都赶在首条消息之前写进会话；单项失败只记一条警示，
     * 不影响其余设置，也不丢会话。前台建会话后 `setCurrent` 会清掉这些待定值；
     * `/new --background` 不接指针，值留着给下一条消息（仍是这个聊天的当前值）。
     */
    async applyPendingSettings(agent, key) {
        const warnings = [];
        const pendingModel = this.pendingSession.model;
        const pendingEffort = this.pendingSession.effort;
        if (pendingModel !== undefined || pendingEffort !== undefined) {
            const fallback = this.hostSelection(agent);
            const base = pendingModel ?? (fallback
                ? {
                    provider: fallback.provider,
                    model: fallback.model,
                    ...(fallback.reasoningEffort !== undefined ? { reasoningEffort: fallback.reasoningEffort } : {}),
                }
                : this.modelResolver.resolveDefault());
            let effort = pendingEffort?.value;
            const hasModel = pendingModel === undefined || await this.modelResolver.hasModel(base.provider, base.model).catch(() => false);
            if (!hasModel) {
                warnings.push(`模型 ${base.provider}/${base.model} 不可用`);
            }
            else if (effort !== undefined) {
                const reasoning = await this.modelResolver.reasoningInfo(base).catch(() => undefined);
                if (!reasoning?.efforts.some((option) => option.id === effort)) {
                    warnings.push(`思考强度 ${effort} 不被模型支持`);
                    effort = undefined;
                }
            }
            if (hasModel && (pendingModel !== undefined || effort !== undefined)) {
                try {
                    agent.model.select({
                        provider: base.provider,
                        model: base.model,
                        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
                    });
                    this.logger.info(`pending model applied: key=${key} → ${base.provider}/${base.model}${effort !== undefined ? ` effort=${effort}` : ''}`);
                }
                catch (err) {
                    warnings.push(`模型 ${base.provider}/${base.model} 没写成: ${errorText(err)}`);
                }
            }
        }
        const permission = this.pendingSession.permission;
        if (permission !== undefined) {
            const presets = this.getPermissionPresetsService();
            if (!presets.names.includes(permission)) {
                warnings.push(`权限预设 ${permission} 不可用`);
            }
            else {
                try {
                    presets.set(agent.id, permission);
                    this.logger.info(`pending permission applied: key=${key} preset=${permission}`);
                }
                catch (err) {
                    warnings.push(`权限预设 ${permission} 没写成: ${errorText(err)}`);
                }
            }
        }
        return warnings.length > 0 ? warnings.join('；') : undefined;
    }
    /**
     * 让刚建好的会话进入团队模式（`/new --team`）。
     *
     * 必须赶在首条消息之前：宿主工具的 when 在步骤准备时求值，晚一步第一轮就看不到
     * 团队工具。失败不回滚会话——会话已经存在，原因带回回执，`/status` 如实显示「关」。
     */
    async enableTeam(agent, key) {
        const teams = this.host.agentTeams();
        if (teams === undefined)
            return '团队服务不可用';
        try {
            await teams.setEnabled(agent.id, true);
            this.logger.info(`team mode enabled: key=${key}`);
            return undefined;
        }
        catch (err) {
            const message = errorMessage(err);
            this.logger.warn(`team enable failed: key=${key} ${message}`);
            return message;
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
            const defaultId = this.defaultPresetId();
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
        const key = this.sessionKey();
        const record = this.getSessionRecord();
        const writeDefault = options.writeDefault === true;
        return this.serializeSelection(record?.sessionId ?? DEFAULT_SELECTION_KEY, async () => {
            const current = record ? this.routeOf(record) : (this.pendingSession.model ?? this.modelResolver.resolveDefault());
            const fallback = this.modelResolver.resolveDefault();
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
                known = await this.modelResolver.hasModel(target.provider, target.model);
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
                    this.pendingSession.model = { provider: target.provider, model: target.model };
                    currentAfter = { provider: target.provider, model: target.model };
                    const pendingEffort = this.pendingSession.effort?.value;
                    if (pendingEffort !== undefined && await this.keepEffortFor(target, pendingEffort) === undefined) {
                        delete this.pendingSession.effort;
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
                    await this.agentDefaultModel.saveSelection({
                        provider: target.provider,
                        model: target.model,
                        ...(keepEffort !== undefined ? { reasoningEffort: keepEffort } : {}),
                    });
                    // settings.yaml 的 agent-default-model 优先于宿主默认选择：写后重读，
                    // 避免回执报了成功、实际默认模型却没变。
                    const applied = this.modelResolver.resolveDefault();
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
        const reasoning = await this.modelResolver.reasoningInfo(route);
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
        const record = this.getSessionRecord(sessionId);
        const route = record ? this.routeOf(record) : (this.pendingSession.model ?? this.modelResolver.resolveDefault());
        return this.effortViewOf(route, this.selectedEffortFor(route, record));
    }
    /** 思考强度当前/默认两行视图 */
    async getEffortSettings() {
        const record = this.getSessionRecord();
        const currentRoute = record ? this.routeOf(record) : (this.pendingSession.model ?? this.modelResolver.resolveDefault());
        const currentView = await this.effortViewOf(currentRoute, this.selectedEffortFor(currentRoute, record));
        const defaultRoute = this.modelResolver.resolveDefault();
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
        const reasoning = await this.modelResolver.reasoningInfo(route);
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
        const key = this.sessionKey();
        const record = this.getSessionRecord();
        const writeDefault = options.writeDefault === true;
        return this.serializeSelection(record?.sessionId ?? DEFAULT_SELECTION_KEY, async () => {
            const currentRoute = record ? this.routeOf(record) : (this.pendingSession.model ?? this.modelResolver.resolveDefault());
            const reasoning = await this.modelResolver.reasoningInfo(currentRoute);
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
            const defaultRoute = this.modelResolver.resolveDefault();
            const defaultReasoning = await this.modelResolver.reasoningInfo(defaultRoute);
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
                    this.pendingSession.effort = { value: effort };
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
                    await this.agentDefaultModel.saveSelection({
                        provider: defaultRoute.provider,
                        model: defaultRoute.model,
                        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
                    });
                    // 写后重读宿主现状：保存没有落地（例如被部署配置覆盖）时不报成功。
                    const appliedEffort = this.selectedEffortOf(this.defaultSelection(), this.modelResolver.resolveDefault());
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
            const state = this.sessionProjections.stateOf(agent.id, 'modelSelection');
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
    /** 部署默认选择（agentDefaultModel.currentSelection） */
    defaultSelection() {
        const selection = this.agentDefaultModel.currentSelection();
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
        const fallback = () => this.modelResolver.resolveDefault();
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
        const key = this.sessionKey();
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
        const record = this.currentRecord(key);
        // preset 是会话创建参数：运行中的会话不能改，必须先明确改默认值
        if (record && !writeDefault) {
            this.logger.debug(`preset switch refused (session immutable): key=${key} → ${targetId}`);
            return { ok: false, reason: 'session-immutable' };
        }
        const current = record ? record.agentPreset : (this.pendingSession.preset ?? this.defaultPresetId());
        const fallback = this.defaultPresetId();
        const currentSame = current === targetId;
        const defaultSame = fallback === targetId;
        if (currentSame && (!writeDefault || defaultSame)) {
            this.logger.debug(`preset switch skipped (already current): key=${key} → ${targetId}`);
            return { ok: true, presetId: targetId, unchanged: true };
        }
        // 2. 当前值：只有新会话（没有运行中的会话）才有待定值
        if (!record && !currentSame) {
            this.pendingSession.preset = targetId;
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
    // ── 权限预设（permission-presets，可选服务） ──
    /**
     * permissionPresets 服务（已加入 inject，缺服务时插件不激活）
     *
     * 它是「沙箱模式 + 审批策略」这一对旋钮的唯一写入口。
     */
    getPermissionPresetsService() {
        return this.host.permissionPresets();
    }
    /**
     * 可切换的权限预设：宿主的 names（配置表顺序 + 在线的 auto）。
     *
     * 不按有没有会话裁剪：auto 虽然写不进部署默认，但没有会话时可以记成「下一个会话
     * 用它」的意图，所以列表面在任何时候都是完整的，菜单与列表不会各说一套。
     */
    listPermissionPresets() {
        const presets = this.getPermissionPresetsService();
        try {
            const names = this.permissionNames(presets);
            return names.map((name) => {
                const option = presets.optionOf?.(name);
                return { id: name, name: option?.name, description: option?.description };
            });
        }
        catch (err) {
            // 目录读不出来不该让 /permission 抛到命令（宿主投影缺失等）
            this.logger.warn(`list permission presets failed: ${errorText(err)}`);
            return [];
        }
    }
    /** 宿主的全量预设名（配置表顺序 + 在线的 auto） */
    permissionNames(presets) {
        return Array.isArray(presets.names) ? presets.names : [];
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
        return this.permissionNames(presets).filter((name) => name !== 'auto' && name !== 'custom');
    }
    /**
     * 某 chat 当前会话生效的权限预设。
     *
     * 会话还在内存里就读它自己的投影；会话还没起来（新聊天、刚 `/new`、重启后尚未打开）
     * 时退回宿主默认预设——下一条消息创建出来的会话就是按这个默认值走的，展示
     * 默认值比什么都不显示更接近「当前」。
     */
    getPermissionPreset(sessionId) {
        const presets = this.getPermissionPresetsService();
        const record = sessionId === undefined ? this.currentRecord() : this.findBySessionId(sessionId);
        return this.currentPermissionPreset(presets, record) ?? this.getDefaultPermissionPreset(presets);
    }
    /** 会话自己或待定的权限预设；取不到时返回 undefined，由调用方回落到部署默认 */
    currentPermissionPreset(presets, record) {
        if (record) {
            try {
                return presets.current(record.sessionId);
            }
            catch (err) {
                this.logger.debug(`permission state unavailable: key=${record.sessionKey} ${errorText(err)}`);
            }
            return undefined;
        }
        // 没有会话：先看待定值（`/permission auto` 等），再看部署默认
        const pending = this.pendingSession.permission;
        if (pending !== undefined && this.permissionNames(presets).includes(pending))
            return pending;
        return undefined;
    }
    /**
     * 部署默认权限预设：现读宿主事实，读坏时按配置里可作默认的预设回退。
     *
     * 读视图只做无副作用回退；回正写回放在新建会话这类写路径（见
     * {@link repairUnreadableDefaultPermission}）。
     */
    getDefaultPermissionPreset(presets = this.getPermissionPresetsService()) {
        try {
            return presets.defaultPreset;
        }
        catch (err) {
            this.logger.debug(`default permission preset unreadable: ${errorText(err)}`);
            return this.deploymentDefaultNames(presets)[0];
        }
    }
    /** 建新会话前确认部署默认可读；读坏时回正配置，避免拖住新会话 */
    repairUnreadableDefaultPermission() {
        let presets;
        try {
            presets = this.getPermissionPresetsService();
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
            this.restoreDefaultPermission(fallback);
        }
    }
    /** 这个预设能不能当部署默认（会话级 auto 与派生的 custom 不行） */
    isDeploymentDefault(presets, preset) {
        return this.deploymentDefaultNames(presets).includes(preset);
    }
    /** 写回部署默认预设（自愈，失败只记日志，不影响展示） */
    restoreDefaultPermission(preset) {
        try {
            void this.getSettingsService()
                .update(PERMISSION_SETTINGS_NS, { defaultPreset: preset })
                .catch((err) => {
                this.logger.warn(`default permission restore failed: preset=${preset} ${errorText(err)}`);
            });
        }
        catch (err) {
            this.logger.warn(`default permission restore failed: preset=${preset} ${errorText(err)}`);
        }
    }
    /**
     * 切换权限预设（沙箱模式 + 审批策略立即生效）。
     *
     * 有会话时写进这个会话（下一轮生效）；没有会话时记成下一条消息要建的会话的
     * 待定值。带 `--default` 才同时写部署默认预设
     * （`settings.update('permission', { defaultPreset })`，与设置页同一个入口）；
     * 写默认失败只记日志，不回滚已生效的当前值。
     *
     * 例外只有 `auto`：它是会话级的实验预设，写不进部署默认（宿主 defaultSettings
     * 只认配置表里的键），所以只改当前值，不能设默认；没有会话时记进
     * `pendingSession.permission`，由下一条消息建出来的会话用上。
     */
    async setPermissionPreset(preset, options = {}) {
        const key = this.sessionKey();
        const presets = this.getPermissionPresetsService();
        const names = this.permissionNames(presets);
        if (!names.includes(preset))
            return { ok: false, reason: 'unknown-preset' };
        const writeDefault = options.writeDefault === true;
        const record = this.currentRecord(key);
        const defaultPreset = this.getDefaultPermissionPreset(presets);
        const current = this.currentPermissionPreset(presets, record) ?? defaultPreset;
        const currentSame = current === preset;
        const defaultSame = defaultPreset === preset;
        const defaultable = this.isDeploymentDefault(presets, preset);
        const viewOf = (currentAfter, defaultAfter) => ({
            hasSession: record !== undefined,
            current: currentAfter,
            pendingAuto: record === undefined && this.pendingSession.permission === 'auto',
            default: defaultAfter,
        });
        // auto 是会话级预设，任何情况下都不能写成部署默认；先拒绝，当前值也不动
        if (writeDefault && !defaultable) {
            this.logger.debug(`permission switch refused (not defaultable): key=${key} preset=${preset}`);
            return { ok: false, reason: 'not-defaultable' };
        }
        // 可重入：目标就是当前生效的预设，且没有同时要求改默认值时直接返回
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
        // 1. 当前值：有会话写进会话，没有会话记成待定
        if (!currentSame) {
            if (!record) {
                this.pendingSession.permission = preset;
            }
            else {
                try {
                    presets.set(record.sessionId, preset);
                }
                catch (err) {
                    // auto 的准入检查失败（集成下线）也会走到这里：如实报错，不静默降级
                    const message = errorText(err);
                    this.logger.warn(`permission switch failed: key=${key} preset=${preset} err=${message}`);
                    return { ok: false, reason: 'failed', message };
                }
            }
        }
        // 2. 默认值：只有显式 --default 才写；写失败只记日志，不回滚已经切过去的当前值
        let defaultChanged = false;
        let defaultError;
        if (writeDefault && !defaultSame) {
            try {
                await this.getSettingsService().update(PERMISSION_SETTINGS_NS, { defaultPreset: preset });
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
    async listAvailableModels() {
        return this.modelResolver.listModels();
    }
    listProviders() {
        return this.modelResolver.listProviders();
    }
    // ── 会话状态 / 统计 ──
    getSessionRecord(sessionId) {
        return sessionId === undefined ? this.currentRecord() : this.findBySessionId(sessionId);
    }
    /**
     * 当前聊天接的会话 id（内存指针优先，其次 prefs 里落盘的映射）。
     *
     * 两处都为空 = 这个聊天还没有会话（首次使用或刚 `/new`），不是错误状态。
     */
    currentSessionId(key = this.sessionKey()) {
        return this.currentByKey.get(key) ?? this.prefs.getSessionId(key);
    }
    /** 某个 sessionId 是不是当前聊天正在接的会话 */
    isCurrentSession(sessionId) {
        return this.currentSessionId() === sessionId;
    }
    /** 会话是否正在生成：非当前会话的署名据此决定给不给「停止」入口 */
    isRunningSession(sessionId) {
        return this.findBySessionId(sessionId)?.agent.status === 'running';
    }
    /**
     * 会话标题（非当前会话的消息头 / 提问 / 审批共用）。
     *
     * 标题由宿主异步生成，取不到时返回 undefined，调用方用兜底名。
     */
    sessionTitle(sessionId) {
        const record = this.findBySessionId(sessionId);
        return record === undefined ? undefined : sessionTitleOf(record);
    }
    /** 把指定会话的工具结果交给宿主投影成展示视图；会话不存在时返回 undefined */
    presentToolResult(sessionId, name, rawArgs, data) {
        const record = this.findBySessionId(sessionId);
        if (record === undefined)
            return undefined;
        return this.host.presentToolResult(record.sessionId, name, rawArgs, data);
    }
    /** 当前聊天有没有可操作的会话（已获取记录，或进程内仍活着的 agent） */
    hasCurrentSession() {
        const sessionId = this.currentSessionId();
        if (sessionId === undefined)
            return false;
        return this.currentRecord() !== undefined || this.agents.get(sessionId) !== undefined;
    }
    /**
     * 给指定会话改标题（`/sessions rename` 的目标段）。
     *
     * 目标必须在已获取集合里，或至少有一个 live agent；冷会话交给
     * `renameSessionWithOpen` 先接回来，不在这里静默 resume。
     */
    renameSession(sessionId, title) {
        const record = this.findAttachedRecord(sessionId);
        if (record)
            return this.renameRecord(record, title);
        const live = this.agents.get(sessionId);
        if (live === undefined)
            return { ok: false, reason: 'no-session' };
        return this.renameLive(sessionId, title);
    }
    /**
     * 给指定会话改标题；冷会话先接回来再改（`/sessions rename`）。
     *
     * 接回只把人请进已获取集合、不改当前指针——改名不是切换会话。已归档的
     * 不替人取消归档，原样交回 `archived`；写句柄在别的客户端手里时也不强抢。
     */
    async renameSessionWithOpen(sessionId, title) {
        const first = this.renameSession(sessionId, title);
        if (first.ok || first.reason !== 'no-session')
            return first;
        // 空标题不值得先接回来：接回是可见的副作用，改不成就不该发生
        if (title.trim() === '')
            return { ok: false, reason: 'invalid', message: '新标题不能为空' };
        const opened = await this.switchSession(sessionId, { openOnly: true });
        if (!opened.ok) {
            switch (opened.reason) {
                case 'archived':
                case 'locked':
                case 'not-found':
                    return { ok: false, reason: opened.reason };
                default: {
                    const message = opened.message === undefined ? {} : { message: opened.message };
                    return { ok: false, reason: 'failed', ...message };
                }
            }
        }
        return this.renameSession(sessionId, title);
    }
    renameRecord(record, title) {
        return this.renameLive(record.sessionId, title);
    }
    /** 统一入口：标题写入宿主日志 + 留痕；空标题在动宿主前就拒绝 */
    renameLive(sessionId, title) {
        const trimmed = title.trim();
        if (trimmed === '')
            return { ok: false, reason: 'invalid', message: '新标题不能为空' };
        const outcome = this.host.renameSession(sessionId, trimmed);
        if (outcome.ok) {
            this.logger.info(`session renamed: sessionId=${sessionId} title=${outcome.title}`);
        }
        else {
            this.logger.warn(`session rename failed: sessionId=${sessionId} reason=${outcome.reason}${outcome.message ? ` err=${outcome.message}` : ''}`);
        }
        return outcome;
    }
    /** 已获取会话快照（出站 / 问答 / 审批共用） */
    listAcquiredSessions() {
        return [...this.records.values()];
    }
    /**
     * 已获取会话里还在跑的工作（重载 / 卸载前的闸门）。
     *
     * 重载会 dispose 整个 fiber，正在生成或有后台任务的会话会被一起打断；
     * 只数插件自己获取过的会话，宿主任意其它会话与这条通道无关。
     */
    busySessions() {
        const busy = [];
        for (const record of this.records.values()) {
            const running = record.agent.status === 'running';
            const liveJobs = this.host.liveJobCount(record.sessionId);
            if (running || liveJobs > 0)
                busy.push({ sessionId: record.sessionId, running, liveJobs });
        }
        return busy;
    }
    /**
     * 停止一个已获取会话的生成与后台任务（`/stop <id>` 与无参 `/stop`）。
     *
     * 先 cancel 生成再 kill 任务：反过来任务结束可能先把已中止的轮次推进一步。
     * 只处理已获取会话；不在集合里按没有处理，绝不偷偷拉起会话。
     */
    stopSessionActivity(sessionId) {
        const record = this.findBySessionId(sessionId);
        if (record === undefined)
            return { cancelled: false, jobs: 0 };
        const cancelled = record.agent.status === 'running';
        if (cancelled)
            record.agent.cancel({ kind: 'user' });
        return { cancelled, jobs: this.host.killLiveJobs(sessionId) };
    }
    /**
     * 停止全部已获取会话的生成与后台任务（`/stop all`）。
     *
     * 与 cancelAllRunning 的区别：空闲但名下有后台任务的会话也要处理，不能只
     * 遍历正在生成的记录。任务结束的回执由宿主 jobs 注册表给，这里只数受理数。
     */
    stopAllActivity() {
        const cancelled = [];
        let jobs = 0;
        for (const record of [...this.records.values()]) {
            if (record.agent.status === 'running') {
                record.agent.cancel({ kind: 'user' });
                this.cancelPendingFor(record.sessionId);
                cancelled.push(record.sessionId);
            }
            jobs += this.host.killLiveJobs(record.sessionId);
        }
        return { cancelled, jobs };
    }
    /** 当前聊天接的会话记录；没有获取过（或已被外部关掉）返回 undefined */
    currentRecord(key = this.sessionKey()) {
        const sessionId = this.currentSessionId(key);
        return sessionId === undefined ? undefined : this.findBySessionId(sessionId);
    }
    getStatus(sessionId) {
        const record = this.getSessionRecord(sessionId);
        const route = this.getEffectiveModel(sessionId);
        return {
            active: !!record,
            sessionId: record?.sessionId,
            provider: route?.provider,
            model: route?.model,
            preset: record?.agentPreset,
            messageCount: this.countMessages(record),
        };
    }
    /**
     * 当前会话名下仍在跑的后台任务数（`/status` 用）。
     *
     * 宿主 jobs 注册表是唯一事实源：任务是否结束只有进程内知道。没有会话或没有
     * jobs 服务时按 0，`/status` 状态行不补后缀、不解释。
     */
    liveJobCount(sessionId) {
        const record = this.getSessionRecord(sessionId);
        return record === undefined ? 0 : this.host.liveJobCount(record.sessionId);
    }
    /**
     * 会话名下仍在生成的子会话数（`/status` 用）。
     *
     * 子会话没有 QQ 侧记录，是否生成只看宿主 agent 注册表；隔代子会话也算。
     */
    async runningChildCount(sessionId) {
        const record = this.getSessionRecord(sessionId);
        if (record === undefined)
            return 0;
        return runningDescendantCount(record.sessionId, this.agents);
    }
    getTokenUsage(sessionId) {
        const record = this.getSessionRecord(sessionId);
        const stats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        if (!record)
            return stats;
        const events = this.host.sessionEvents(record.sessionId);
        if (!events)
            return stats;
        for (const event of events) {
            if (event.type !== 'assistant/message')
                continue;
            const usage = event.data?.usage;
            if (!usage)
                continue;
            stats.input += usage.inputTokens ?? 0;
            stats.output += usage.outputTokens ?? 0;
            stats.cacheRead += usage.cacheReadTokens ?? 0;
            stats.cacheWrite += usage.cacheWriteTokens ?? 0;
        }
        return stats;
    }
    /**
     * 上下文占用：最后一条 assistant/message 的 totalTokens + 最后一次请求的窗口大小。
     *
     * 两个数来自不同事件：
     *   - used   ← assistant/message.data.usage.totalTokens（该轮请求的上下文大小）
     *   - window ← request/context.data.contextWindow（模型窗口，由宿主写入）
     * 都取「最后一次」，因为会话是单调增长的。
     */
    getContextUsage(sessionId) {
        const record = this.getSessionRecord(sessionId);
        const usage = {};
        if (!record)
            return usage;
        const events = this.host.sessionEvents(record.sessionId);
        if (!events || events.length === 0)
            return usage;
        for (let i = events.length - 1; i >= 0; i--) {
            const event = events[i];
            if (!event)
                continue;
            if (event.type === 'assistant/message' && usage.used === undefined) {
                const total = event.data?.usage?.totalTokens;
                if (typeof total === 'number')
                    usage.used = total;
            }
            if (event.type === 'request/context' && usage.window === undefined) {
                const data = event.data;
                if (typeof data?.contextWindow === 'number')
                    usage.window = data.contextWindow;
                if (typeof data?.provider === 'string')
                    usage.provider = data.provider;
                if (typeof data?.model === 'string')
                    usage.model = data.model;
            }
            if (usage.used !== undefined && usage.window !== undefined)
                break;
        }
        return usage;
    }
    /**
     * 生成中的现场：本轮耗时、当前步骤、正在执行的动作与重试退避。
     *
     * 只读事件流，不持有状态、不挂监听：/status 每次现算，不为进度增加生命周期。
     * 找不到未结束的 turn 时返回 undefined（刚结束，或日志被压缩过）。
     */
    getTurnProgress(sessionId) {
        const record = this.getSessionRecord(sessionId);
        if (!record)
            return undefined;
        const events = this.host.sessionEvents(record.sessionId);
        if (!events || events.length === 0)
            return undefined;
        // 末尾往回找本轮起点；先遇到 turn/end 说明本轮已结束
        let startIndex = -1;
        for (let i = events.length - 1; i >= 0; i--) {
            const type = events[i]?.type;
            if (type === 'turn/end')
                return undefined;
            if (type === 'turn/start') {
                startIndex = i;
                break;
            }
        }
        if (startIndex === -1)
            return undefined;
        const startedAt = events[startIndex]?.time;
        if (typeof startedAt !== 'number')
            return undefined;
        let step;
        let waitingSince = startedAt;
        let retry;
        // callId → 工具名与开始时间；并行调用时展示最早未完成的那个
        const pending = new Map();
        for (let i = startIndex + 1; i < events.length; i++) {
            const event = events[i];
            if (!event)
                continue;
            const data = event.data;
            const time = typeof event.time === 'number' ? event.time : waitingSince;
            switch (event.type) {
                case 'step/start': {
                    const value = data?.step;
                    if (typeof value === 'number')
                        step = value;
                    waitingSince = time;
                    break;
                }
                case 'tool/call': {
                    const callId = data?.callId;
                    const name = data?.name;
                    if (typeof callId === 'string' && typeof name === 'string') {
                        pending.set(callId, { name, since: time });
                    }
                    waitingSince = time;
                    retry = undefined;
                    break;
                }
                case 'tool/result': {
                    const message = data?.message;
                    const callId = typeof message?.callId === 'string' ? message.callId : undefined;
                    if (callId !== undefined) {
                        pending.delete(callId);
                    }
                    else {
                        // 没有 callId 的日志按先进先出配对
                        const oldest = pending.keys().next();
                        if (!oldest.done)
                            pending.delete(oldest.value);
                    }
                    waitingSince = time;
                    break;
                }
                case 'assistant/message': {
                    waitingSince = time;
                    retry = undefined;
                    break;
                }
                case 'llm/retry': {
                    const attempt = data?.retry;
                    const delayMs = data?.delayMs;
                    if (typeof attempt === 'number' && typeof delayMs === 'number') {
                        retry = { attempt, delayMs, since: time };
                    }
                    break;
                }
                case 'llm/retry-started': {
                    retry = undefined;
                    waitingSince = time;
                    break;
                }
            }
        }
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        if (pending.size > 0) {
            let oldest;
            for (const item of pending.values()) {
                if (!oldest || item.since < oldest.since)
                    oldest = item;
            }
            return {
                elapsedMs,
                step,
                waiting: 'tool',
                waitingSince: oldest?.since ?? waitingSince,
                toolName: oldest?.name,
                retry,
            };
        }
        return { elapsedMs, step, waiting: 'model', waitingSince, retry };
    }
    exportMarkdown() {
        const record = this.getSessionRecord();
        if (!record)
            return '';
        const events = this.host.sessionEvents(record.sessionId);
        if (!events || events.length === 0)
            return '';
        const lines = [`# QQ 会话导出\n`, `> session: ${record.sessionId}\n`];
        for (const event of events) {
            if (event.type === 'user/message') {
                const text = extractMessageText(event.message);
                if (text)
                    lines.push(`## 用户\n\n${text}\n`);
            }
            else if (event.type === 'assistant/message') {
                const text = extractMessageText(event.message);
                if (text)
                    lines.push(`## 助手\n\n${text}\n`);
            }
        }
        return lines.join('\n');
    }
    countMessages(record) {
        if (!record)
            return 0;
        const events = this.host.sessionEvents(record.sessionId);
        if (!events)
            return 0;
        let count = 0;
        for (const event of events) {
            if (event.type === 'user/message' || event.type === 'assistant/message') {
                count += 1;
            }
        }
        return count;
    }
    // ── Session 生命周期管理 ──
    /** 聊天会话只有一个：任何私聊窗口都指向同一个 key */
    sessionKey() {
        return `qqterm:${this.config.appId}:chat`;
    }
    /**
     * 同一个会话的选择写入串行化。
     *
     * `/model` 与 `/reasoning` 都是「读当前选择 → 拼新选择 → 写回」，并发进入会
     * 用旧值覆盖对方（例如 /reasoning 读到 A 模型后 /model 换成 B，再把 A 写回）。
     * 没有活跃会话时用 DEFAULT_SELECTION_KEY 串部署默认值。只保护 QQ 渠道自己的
     * 写入：Web 端同时改同一个会话时不在这条链上（两边都只是 append 一条选择事件）。
     */
    serializeSelection(sessionId, operation) {
        const previous = this.selectionChains.get(sessionId) ?? Promise.resolve();
        const result = previous.then(operation);
        this.selectionChains.set(sessionId, result.then(() => undefined, () => undefined));
        return result;
    }
    /** 宿主命令登记簿（inject 保证存在） */
    get commands() {
        return this.host.commands();
    }
    /** 宿主会话 projection 注册表（inject 保证存在） */
    get sessionProjections() {
        return this.host.sessionProjections();
    }
    /** 宿主部署默认模型选择（inject 保证存在） */
    get agentDefaultModel() {
        return this.host.agentDefaultModel();
    }
    /** 把当前会话 id 落盘，后续（重启、切换、并发调用）一律以 prefs 为准 */
    persistSessionId(sessionKey, sessionId) {
        if (this.prefs.getSessionId(sessionKey) !== sessionId) {
            this.prefs.setSessionId(sessionKey, sessionId);
        }
    }
    async composePreset(presetId) {
        const presets = this.getPresetsService();
        if (!presets)
            return {};
        try {
            const resolved = await presets.resolve(presetId);
            const resolvedId = resolved.id;
            return {
                agentPreset: resolvedId,
                setup: async (agentCtx) => {
                    await presets.mount(agentCtx, resolvedId);
                },
            };
        }
        catch (err) {
            this.logger.warn(`qqterm: preset ${presetId ?? '(default)'} unavailable: ${errorMessage(err)} — using host composition`);
            return {};
        }
    }
    /** 获取或恢复或创建当前会话（get → resume → create）；同 key 并发合并为一次 */
    async getOrCreate() {
        return (await this.getOrCreateResult()).record;
    }
    /** 同 getOrCreate，但把创建时的一次性事实随结果返回，不挂到记录上 */
    async getOrCreateResult() {
        const key = this.sessionKey();
        const existing = this.currentRecord(key);
        if (existing) {
            this.touch(existing);
            return { record: existing };
        }
        // singleflight：同 key 并发复用同一次 resume/create，后到者只更新回复目标
        const pending = this.inflight.get(key);
        if (pending) {
            const shared = await pending;
            this.touch(shared.record);
            return shared;
        }
        const task = this.openSession(key);
        this.inflight.set(key, task);
        try {
            return await task;
        }
        finally {
            this.inflight.delete(key);
        }
    }
    /**
     * 收到一条消息后刷新会话记录上的「当前聊天」信息。
     *
     * 同一条记录可能被多个 QQ 窗口复用（聊天会话只有一个），这几项必须跟着最后
     * 一条消息走，否则 prompt、提问作答与回复目标会停在第一个说话的窗口上。
     */
    touch(_record) { }
    /** 改当前会话指针并落盘（prefs 仍只记 current） */
    setCurrent(key, sessionId) {
        this.currentByKey.set(key, sessionId);
        this.persistSessionId(key, sessionId);
        // 接到会话：模型 / 强度 / preset / 权限落到会话上，工作树 / 团队开关也只对
        // 这一个新会话有效——一并消费掉
        this.pendingSession = { worktree: false, team: false };
    }
    /**
     * 只清指针（内存 + prefs），不动待定的建会话意图。
     *
     * 外部归档只改变「这个会话还能不能当当前会话」这一件事：下一条消息要建的会话
     * 带工作树还是团队，是用户在归档之前定的，跟归档无关。
     */
    clearPointer(key) {
        this.currentByKey.delete(key);
        if (this.prefs.getSessionId(key) !== undefined)
            this.prefs.clearSessionId(key);
    }
    /**
     * 清掉当前指针：“这个聊天现在没有会话，下一条消息再建”。
     *
     * 内存与 prefs 一起清，避免 `currentSessionId()` 的两处来源指向不同状态；
     * 目录保留，新会话仍落在上次的工作区。删空不是中间态，而是与“从未聊过”
     * 完全相同的空状态——不需要为它另设展示分支。
     */
    clearCurrent(key) {
        this.clearPointer(key);
        // 待定开关与当前值都留给下一条消息：/new 只是清指针，没说要取消刚开的开关；
        // 建会话或切换会话时才消费（见 setCurrent）
    }
    /** getOrCreate 的实际打开流程（已通过 singleflight 保证同 key 串行） */
    async openSession(key) {
        // prefs 命中 = 已知存量会话；miss = 全新会话（含刚按过 `/new`），铸一个新 id 后创建
        const mapped = this.prefs.getSessionId(key);
        const sessionId = mapped ?? mintSessionId();
        this.logger.info(`getOrCreate: key=${key} sessionId=${sessionId}`);
        // 这个聊天的工作区：新会话落在它里面，恢复的会话以它自己的 header 为准。
        // 存进来的已经是工作区目录（写点归一），这里不再二次归一
        let directory = this.chatDirectory();
        // 已经获取过这个会话（`/to` 先拿到、或 `/sessions resume` 接上）：直接复用记录
        const known = this.records.get(sessionId);
        if (known) {
            this.touch(known);
            this.setCurrent(key, sessionId);
            this.setChatDir(this.headerCwd(known.agent) ?? directory);
            return { record: known };
        }
        let agent;
        let handle;
        let agentPreset;
        let worktree;
        let teamError;
        let settingWarning;
        const live = this.agents.get(sessionId);
        if (live) {
            agent = live;
            agentPreset = await this.resolvePersistedPreset(sessionId);
            directory = this.host.sessionDirectory(sessionId) ?? directory;
            this.logger.info(`reusing live agent: key=${key}`);
        }
        else {
            // preset 只解析一次：resume/create 共用同一组合，避免重复 resolve/mount 目录。
            // 优先 session 当初的 preset（started 锁定语义）；全新会话先看待定值，再回落到核心默认值。
            const persistedPreset = await this.resolvePersistedPreset(sessionId);
            const presetId = mapped === undefined
                ? (this.pendingSession.preset ?? persistedPreset)
                : persistedPreset;
            const composed = await this.composePreset(presetId);
            agentPreset = composed.agentPreset;
            try {
                // 与核心一致：agentOptions 是响应式 getter，会话里记录过的选择优先
                const resumeOptions = this.agentOptionsFor();
                const resumed = await this.agents.resume({
                    resumeSessionId: sessionId,
                    agentOptions: resumeOptions,
                    ...(composed.setup ? { setup: composed.setup } : {}),
                });
                agent = resumed.agent;
                handle = resumed;
                directory = this.host.sessionDirectory(sessionId) ?? directory;
                try {
                    directory = await this.restoreWorktree(agent, directory);
                }
                catch (err) {
                    // 目录回不来就别把这个 agent 留在宿主里跑：先还句柄再上抛
                    await handle.dispose().catch(() => { });
                    throw err;
                }
                const resumedRoute = this.hostSelection(agent) ?? this.modelResolver.resolveDefault();
                this.logger.info(`resumed session: key=${key} preset=${agentPreset ?? 'none'} route=${resumedRoute.provider}/${resumedRoute.model}`);
            }
            catch (err) {
                // 目录重建失败不是「会话不存在」：换个会话也不能把树找回来，直接上抛
                if (err instanceof WorktreeError)
                    throw err;
                if (!(await this.mayCreateAfterResumeFailure(key, sessionId, err)))
                    throw err;
                mkdirSync(directory, { recursive: true });
                const created = await this.spawnSession(key, sessionId, directory, agentPreset, composed.setup, this.pendingSession.worktree);
                agent = created.agent;
                handle = created.handle;
                directory = created.directory;
                worktree = created.worktree;
                // 团队模式要赶在首条消息之前落进会话日志；失败只带回原因，不回滚会话
                if (this.pendingSession.team)
                    teamError = await this.enableTeam(agent, key);
                // 无会话时设的模型 / 思考强度 / 权限也赶在首条消息之前落到这个会话上；
                // 成功建会话后 setCurrent 会清掉待定值，失败则保留
                settingWarning = await this.applyPendingSettings(agent, key);
                this.logger.info(`created new session: key=${key} sessionId=${sessionId} preset=${agentPreset ?? 'none'} cwd=${directory}`);
            }
        }
        const record = {
            sessionKey: key,
            sessionId,
            agent,
            ...(handle ? { handle } : {}),
            ...(agentPreset ? { agentPreset } : {}),
        };
        const facts = {
            ...(worktree === undefined
                ? {}
                : {
                    worktreeReceipt: {
                        baseCommit: worktree.tree.baseCommit,
                        ...(worktree.parent === undefined ? {} : { parent: worktree.parent }),
                    },
                }),
            ...(teamError === undefined ? {} : { teamError }),
            ...(settingWarning === undefined ? {} : { settingWarning }),
        };
        this.records.set(sessionId, record);
        this.setCurrent(key, sessionId);
        // 工作区跟着会话走：落点取会话的工作区（header.cwd），不是它的运行目录（树路径）
        const workspace = this.headerCwd(agent) ?? directory;
        if (workspace)
            this.setChatDir(workspace);
        // 挂载到对应工作区（侧边栏可见性）；fail-soft、异步执行，不阻塞消息处理。
        // 宿主只在客户端 session.create RPC 时挂载会话，插件会话不走那条路径，
        // 所以这里补挂一次（幂等，升级后老会话也会补上）。
        // 必须传 header.cwd（建会话时的目录）：attachSession 校验它等于工作区路径，
        // 传工作树路径会凭空长出一个以树名命名的工作区。
        const attachCwd = this.headerCwd(agent) ?? directory;
        if (attachCwd)
            void this.host.attachSessionToWorkspace(sessionId, attachCwd);
        return { ...facts, record };
    }
    /**
     * 新会话要不要开在工作树里：要就返回建树的基点（主仓库根）。
     *
     * 只有 `/new --worktree` 显式要求才建。部署没有 worktrees 服务时不建、也不提；
     * 目录不是任何 Git 仓库时同样不建，由 spawnSession 按建树失败报原因。
     * 会话只读不在预检里拦：照常交给宿主的 create，被拒就整个会话不建、只回报原因。
     */
    worktreeBase(directory, wanted) {
        if (!wanted)
            return undefined;
        if (this.host.worktrees() === undefined)
            return undefined;
        return mainRepositoryRoot(directory);
    }
    /**
     * 新建会话：要求开树（`/new --worktree`、`/new --background -w`）就开在树里，否则就地。
     *
     * `wanted` 由调用方传入（当前指针的意图，或后台启动自带的要求），这里不读也不清
     * `pendingSession.worktree`：清意图发生在 `/new`、`/clear`（`clearCurrent`）与 `setCurrent`；`/to`、`/pull` 只打开不切换，不清。
     *
     * 宿主不回滚建树的半成品（分支与检出可能留下），这里只关掉刚创建的 agent：
     * 指针与已获取集都不动；意图保留，用户重发一次就会重新尝试。
     * 读不到 chatDir 的 HEAD 时直接抛 `base` 错误，agent 都还没有创建。
     */
    async spawnSession(key, sessionId, directory, agentPreset, setup, wanted) {
        const base = this.worktreeBase(directory, wanted);
        // 要求开树却不在任何 Git 仓库里：树建不出来，会话也不建——结果与建树失败一致
        if (wanted && base === undefined && this.host.worktrees() !== undefined) {
            throw new WorktreeError('create', WORKTREE_NOT_REPO_REASON);
        }
        // 基点按 chatDir 的 HEAD 算：宿主默认取 repository root 的 HEAD，在树里再开会话
        // 会从主检出而不是当前分支拉出。读不到 HEAD 就不建会话——不降级到主检出。
        const plan = base === undefined
            ? undefined
            : { base, head: await this.headForWorktree(directory) };
        this.repairUnreadableDefaultPermission();
        const created = await this.agents.create({
            sessionId,
            // 树的池与 .git/worktrees 登记都落在基点下，所以 header.cwd 必须是基点
            meta: {
                cwd: plan?.base ?? directory,
                ...(agentPreset ? { agentPreset } : {}),
            },
            agentOptions: this.agentOptionsFor(),
            ...(setup ? { setup } : {}),
        });
        const worktrees = this.host.worktrees();
        if (plan === undefined || worktrees === undefined) {
            return { agent: created.agent, handle: created, directory };
        }
        try {
            const tree = await worktrees.create(created.agent.id, { from: plan.head.commit }, AbortSignal.timeout(WORKTREE_TIMEOUT_MS));
            this.logger.info(`created worktree: key=${key} branch=${tree.branch} path=${tree.path}`);
            return {
                agent: created.agent,
                handle: created,
                directory: tree.path,
                worktree: {
                    tree,
                    ...(plan.head.branch === undefined ? {} : { parent: plan.head.branch }),
                },
            };
        }
        catch (err) {
            this.logger.warn(`worktree creation failed: key=${key} ${errorMessage(err)}`);
            created.agent.cancel({ kind: 'user' });
            await created.dispose().catch(() => { });
            throw new WorktreeError('create', worktreeFailureText(err), err, plan.head.branch);
        }
    }
    /**
     * 读 chatDir 的 HEAD 提交；读不到就建不了树，本次会话不创建（不降级到主检出 HEAD）。
     */
    async headForWorktree(directory) {
        const head = await this.host.headOf(directory);
        if (head === undefined) {
            this.logger.warn(`worktree base unreadable: directory=${directory}`);
            throw new WorktreeError('base', '没能读到当前分支的提交');
        }
        return head;
    }
    /**
     * 恢复会话的工作目录：树被归档清理删掉时就地重建。
     *
     * 宿主 restore 只重建检出、不切调用方目录，所以成功后才轮到插件把目录改回树
     * 路径。目录还在、会话不在树里（非仓库 / headless）时原样返回。
     */
    async restoreWorktree(agent, directory) {
        const worktrees = this.host.worktrees();
        if (worktrees === undefined)
            return directory;
        const creation = this.worktreeCreations(agent).find((entry) => entry.owned)?.worktree;
        if (creation === undefined || existsSync(creation.path))
            return directory;
        if (!samePath(directory, creation.path))
            return directory;
        try {
            const restored = await worktrees.restore(agent.id, creation, AbortSignal.timeout(WORKTREE_TIMEOUT_MS));
            this.logger.info(`restored worktree: path=${restored.path} branchRecreated=${restored.branchRecreated}`);
            return restored.path;
        }
        catch (err) {
            this.logger.warn(`worktree restore failed: ${errorMessage(err)}`);
            throw new WorktreeError('restore', worktreeFailureText(err), err);
        }
    }
    /**
     * 会话创建时的目录（= header.cwd），工作区挂载与建树都按它算。
     *
     * 运行期 cd 只改 workingDirectory，不该把工作区挂载点或建树基点带走。
     */
    headerCwd(agent) {
        const header = agent.session?.header;
        return typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined;
    }
    /**
     * 会话日志里的工作树投影（创建顺序）；没有该投影返回空数组。
     *
     * 模型自己调 `create_worktree` 建的树也写同一条记录，所以这里不等于「插件建的」。
     */
    worktreeCreations(agent) {
        try {
            const state = this.sessionProjections.stateOf(agent.id, 'worktree');
            return Array.isArray(state?.created) ? state.created : [];
        }
        catch (err) {
            this.logger.debug(`worktree projection unavailable: ${errorMessage(err)}`);
            return [];
        }
    }
    /** 当前会话所在的工作树（/status 用）；没有投影返回 undefined */
    worktreeOf(sessionId) {
        const record = this.getSessionRecord(sessionId);
        if (record === undefined)
            return undefined;
        const creations = this.worktreeCreations(record.agent);
        if (creations.length === 0)
            return undefined;
        const current = this.host.sessionDirectory(record.sessionId);
        const match = current === undefined
            ? undefined
            : creations.find((entry) => samePath(entry.worktree.path, current));
        const picked = (match ?? creations[creations.length - 1])?.worktree;
        return picked === undefined
            ? undefined
            : { branch: picked.branch, baseCommit: picked.baseCommit, path: picked.path };
    }
    /**
     * 当前会话的团队模式（/status 用）：读会话日志里的团队投影，不依赖 agentTeams
     * 服务——没装团队包时取不到投影，返回 undefined，这一行整行不出现。
     *
     * 从未选过模式时（投影里 enabled 为空）按「关」算：与宿主 `isEnabled` 同一口径。
     */
    teamEnabled(sessionId) {
        const record = this.getSessionRecord(sessionId);
        if (record === undefined)
            return undefined;
        try {
            const state = this.sessionProjections.stateOf(record.sessionId, 'agentTeam');
            if (state === undefined)
                return undefined;
            return state.enabled === true;
        }
        catch (err) {
            this.logger.debug(`team projection unavailable: ${errorMessage(err)}`);
            return undefined;
        }
    }
    /** 已获取会话有没有工作树（归档回执用）；冷会话查不到，按没有处理 */
    hasWorktree(sessionId) {
        const record = this.records.get(sessionId);
        return record !== undefined && this.worktreeCreations(record.agent).length > 0;
    }
    /**
     * resume 失败后是否允许首次创建。
     *
     * 只有「会话确实不在盘上」才可创建：损坏/占用/后端故障沿用同一 id 重建，会把
     * 同一 sessionId 写进多个 project 目录，宿主 `list()` 随后报 duplicate，会话
     * 列表整体打不开（对齐宿主 `restoreOrCreateConfigured` 的 fail-loud 语义）。
     *
     * @returns 允许创建返回 true；拒绝时已记录 warn，调用方应抛出原 resume 错误。
     */
    async mayCreateAfterResumeFailure(key, sessionId, resumeError) {
        const context = `key=${key} sessionId=${sessionId} resumeErr=${errorText(resumeError)}`;
        let exists;
        try {
            exists = await this.host.sessionExists(sessionId);
        }
        catch (probeError) {
            // 求证本身失败（持久化后端故障）：无法断言不在盘上，按存在处理
            this.logger.warn(`refusing to recreate session, existence unknown: ${context} probeErr=${errorText(probeError)}`);
            return false;
        }
        if (exists === true) {
            this.logger.warn(`refusing to recreate existing session: ${context}`);
            return false;
        }
        if (exists === undefined) {
            // 宿主无 sessionPersistence.stat：没有求证手段，只能按 resume 结果创建（= 修复前行为）
            this.logger.warn(`creating session without existence check (host lacks sessionPersistence.stat): ${context}`);
        }
        return true;
    }
    /**
     * 按 sessionId 查已获取记录。
     *
     * 宿主把同一个 id 换成了另一个 live agent（外部 dispose 后重开）时，旧记录
     * 已经失效：摘掉并返回 undefined，避免把事件转发到死 agent。
     */
    findBySessionId(sessionId) {
        const record = this.records.get(sessionId);
        if (!record)
            return undefined;
        const live = this.agents.get(sessionId);
        if (live !== undefined && live !== record.agent) {
            this.records.delete(sessionId);
            this.cancelPendingFor(sessionId);
            this.logger.info(`acquired session replaced externally, dropped: sessionId=${sessionId}`);
            return undefined;
        }
        return record;
    }
    /**
     * 查一条还能用的已获取记录（\/to 与改名共用）。
     *
     * 借来的记录没有 handle，只能靠 registry 判断是否还活着；宿主那侧已经关掉的
     * 当作没获取过，交给调用方重新打开。自带记录只看 findBySessionId 的替换判定。
     */
    findAttachedRecord(sessionId) {
        const record = this.findBySessionId(sessionId);
        if (record === undefined || record.handle !== undefined)
            return record;
        if (this.agents.get(sessionId) !== undefined)
            return record;
        this.records.delete(sessionId);
        this.cancelPendingFor(sessionId);
        return undefined;
    }
    findByAgent(agent) {
        const record = this.records.get(agent.id);
        return record?.agent === agent ? record : undefined;
    }
    /** 某个 sessionId 是否还有 live agent（`/to` 的目标校验用） */
    hasLiveSession(sessionId) {
        return this.agents.get(sessionId) !== undefined;
    }
    /**
     * 按用户输入解析会话目标（/to /pull /diff /status /stop 共用）。
     *
     * 候选集与 `/sessions` 列表同一口径：只认列表里看得见的会话；列表读不到时
     * 退回已获取集合。`acceptUnlisted` 只给 `/to`（live 会话）与 `/pull`（任意
     * 已写出的 id 前缀）用，其它命令不得据此把不存在的会话当成目标。
     */
    async resolveSessionTarget(raw, options = {}) {
        let entries;
        try {
            entries = (await this.listVisibleSessions()).map((session) => ({ id: session.id }));
        }
        catch (err) {
            this.logger.warn(`session list unavailable while resolving target: ${errorMessage(err)}`);
            entries = this.listAcquiredSessions().map((record) => {
                const title = sessionTitleOf(record);
                return { id: record.sessionId, ...(title === undefined ? {} : { title }) };
            });
        }
        const matched = matchSessionTarget(entries, raw);
        if (matched.ok) {
            const title = (await this.loadSessionTitles([matched.entry.id])).get(matched.entry.id);
            return {
                ok: true,
                target: {
                    sessionId: matched.entry.id,
                    ...(title === undefined ? {} : { title }),
                },
            };
        }
        const candidate = targetIdCandidate(raw);
        if (candidate !== undefined) {
            const accepted = options.acceptUnlisted === 'any'
                || (options.acceptUnlisted === 'live' && this.hasLiveSession(candidate));
            if (accepted)
                return { ok: true, target: { sessionId: candidate } };
        }
        return { ok: false, error: matched.error };
    }
    /** 把目标会话接回已获取集合（不切当前会话）；接不回来如实给出原因 */
    async ensureSessionAttached(sessionId, options = {}) {
        const existing = this.findBySessionId(sessionId);
        if (existing !== undefined)
            return { ok: true, record: existing };
        let opened;
        try {
            opened = await this.switchSession(sessionId, { openOnly: true });
        }
        catch (err) {
            const message = errorMessage(err);
            this.logger.warn(`session open failed: verb=${options.verb ?? 'open'} id=${sessionId} err=${message}`);
            return { ok: false, reason: 'failed', message };
        }
        if (!opened.ok) {
            if (opened.reason === 'not-found' || opened.reason === 'locked' || opened.reason === 'archived') {
                return { ok: false, reason: opened.reason };
            }
            const message = opened.reason === 'failed' ? opened.message : undefined;
            return message === undefined
                ? { ok: false, reason: 'failed' }
                : { ok: false, reason: 'failed', message };
        }
        const record = this.findBySessionId(sessionId);
        if (record === undefined) {
            this.logger.warn(`session open returned no record: verb=${options.verb ?? 'open'} id=${sessionId}`);
            return { ok: false, reason: 'failed', message: '会话没接回来' };
        }
        return { ok: true, record };
    }
    /** 解析并接回会话：解析失败与打开失败分开交给调用方渲染 */
    async openSessionTarget(raw, options = {}) {
        const resolved = await this.resolveSessionTarget(raw, options.acceptUnlisted === undefined ? {} : { acceptUnlisted: options.acceptUnlisted });
        if (!resolved.ok)
            return { ok: false, stage: 'resolve', error: resolved.error };
        const attached = await this.ensureSessionAttached(resolved.target.sessionId, options.verb === undefined ? {} : { verb: options.verb });
        if (!attached.ok) {
            const message = attached.reason === 'failed' && attached.message !== undefined
                ? { message: attached.message }
                : {};
            return { ok: false, stage: 'open', target: resolved.target, reason: attached.reason, ...message };
        }
        return { ok: true, target: resolved.target, record: attached.record };
    }
    /**
     * `/pull` 的事实快照：会话日志 + 还在等的问题。
     *
     * 全部现读宿主（`sessionQuery.readSession` / 问答题投影），插件不留缓存：
     * 同一个会话连拉两次、或先看 Web 再拉，结果只取决于宿主此刻的状态。
     * 日志读不到（不存在 / 回放校验失败）返回 undefined，由命令如实回绝。
     */
    async pullSnapshot(sessionId) {
        const events = await this.host.sessionLog(sessionId);
        if (events === undefined)
            return undefined;
        const live = this.hasLiveSession(sessionId);
        const questions = live ? (await this.host.pendingQuestions(sessionId)) ?? [] : [];
        return { events, live, questions };
    }
    /**
     * `/new`：清掉当前指针，下一条消息再建会话。
     *
     * 旧会话仍然 live、仍在已获取集合里，继续把输出发回 QQ（带 `#短id`）；
     * 不 cancel、不 dispose、不清 pending。这里不预先铸 id：没有会话就是没有
     * 指针，`/sessions` 不会显示一条点「恢复」必然失败的当前项。
     */
    async remove() {
        const key = this.sessionKey();
        this.clearCurrent(key);
        this.logger.info(`new session: key=${key} (current cleared; previously acquired sessions stay live)`);
    }
    /**
     * `/clear` `/reset`：停掉当前会话，再清空指针。
     *
     * 与 `remove()` 的区别：这里会把当前会话从已获取集合里摘掉——cancel 正在
     * 生成的回合，有 handle 的 dispose，借来的只丢引用；它不再回 QQ。其它已获取
     * 会话不受影响，工作区也不变。
     *
     * @returns 是否真的停掉了一个已获取的当前会话
     */
    async resetCurrentSession() {
        const key = this.sessionKey();
        const record = this.currentRecord(key);
        // 先清指针再释放：dispose 可能要等，期间新消息不能又落回旧会话
        this.clearCurrent(key);
        if (!record) {
            this.logger.info(`new session: key=${key} (no current session to stop)`);
            return false;
        }
        await this.dropRecord(record, { cancel: true, dispose: true });
        this.logger.info(`session reset: key=${key} (stopped sessionId=${record.sessionId})`);
        return true;
    }
    /**
     * `/clear all` `/reset all`：停掉所有已获取会话，再清空指针。
     *
     * 不分 running / idle：全部 cancel、清 pending、有 handle 的 dispose，
     * 回到“没有会话”。工作区不变。
     *
     * @returns 被停掉的会话数
     */
    async resetAllSessions() {
        const key = this.sessionKey();
        const records = [...this.records.values()];
        // 先清指针：循环里的 await 期间新消息不能落回任何一个旧会话
        this.clearCurrent(key);
        for (const record of records) {
            await this.dropRecord(record, { cancel: true, dispose: true });
        }
        this.logger.info(`all sessions reset: key=${key} (stopped=${records.length})`);
        return records.length;
    }
    /**
     * 把一条 prompt 交给宿主，记下落点与消息 id。
     *
     * 生成中按宿主 `ui-conversation.busyEnter` 决定：`steer` 走 `agent.steer`
     * （下一步消费），其余一律 `followup`（排队到本轮之后）。空闲永远 followup。
     * 设置读不到时按 queue——`followup` 就是宿主的排队原语，插件不另存默认值。
     */
    async submitPrompt(record, text) {
        // 手打的 `@session:#短id` 由宿主层换成它认的 mention；翻不动就按原文发
        const refs = this.host.sessionReferences();
        const body = refs === undefined ? text.trim() : await refs.translate(record.sessionId, text.trim());
        // 原文留档：轮次失败后「重发」要用（宿主没有重跑已结束一轮的 API）
        record.lastPrompt = body;
        const message = this.host.createUserMessage(body);
        const running = record.agent.status === 'running';
        const steering = running && this.busyEnterBehavior() === 'steer';
        if (steering)
            record.agent.steer(message);
        else
            record.agent.followup(message);
        const placement = !running ? 'started' : steering ? 'steered' : 'queued';
        return { messageId: message.id, placement };
    }
    /** 宿主 `ui-conversation.busyEnter`：只有显式 steer 才插话，其余（含读不到）排队 */
    busyEnterBehavior() {
        try {
            const descriptor = this.getSettingsService()
                .describe()
                .find((entry) => entry.ns === BUSY_ENTER_SETTINGS_NS);
            return descriptor?.value?.[BUSY_ENTER_FIELD] === 'steer' ? 'steer' : 'queue';
        }
        catch (err) {
            this.logger.debug(`busyEnter unavailable: ${errorText(err)}`);
            return 'queue';
        }
    }
    /** 部署是否有排队消息改写入口（sessionController.updateQueue） */
    canMutateQueue() {
        return this.host.queueMutation() !== undefined;
    }
    /** 部署是否有跨会话引用：三处「引用」入口都先问它 */
    sessionReferencesAvailable() {
        return this.host.sessionReferences() !== undefined;
    }
    /** 把一条仍在排队的消息改成插话；不 cancel、不改当前指针 */
    async steerQueued(sessionId, itemId) {
        const mutation = this.host.queueMutation();
        if (mutation === undefined)
            return { ok: false, reason: 'failed' };
        const outcome = await mutation.steer(sessionId, itemId);
        return outcome.ok
            ? { ok: true }
            : {
                ok: false,
                reason: outcome.reason,
                ...(outcome.message === undefined ? {} : { message: outcome.message }),
            };
    }
    /** 删除一条仍在排队的消息；不 cancel、不改当前指针、不动别的队列项 */
    async removeQueued(sessionId, itemId) {
        const mutation = this.host.queueMutation();
        if (mutation === undefined)
            return { ok: false, reason: 'failed' };
        const outcome = await mutation.remove(sessionId, itemId);
        return outcome.ok
            ? { ok: true }
            : {
                ok: false,
                reason: outcome.reason,
                ...(outcome.message === undefined ? {} : { message: outcome.message }),
            };
    }
    /** 目标会话是否在等一条回答（`/to` 据此拒绝带引用的整条消息：答案不接受引用） */
    isAwaitingAnswer(sessionId) {
        return this.hasPendingQuestion(sessionId);
    }
    /** 入站文本作答：显式 answer target > 当前会话的待答问题，由会话层唯一解析目标 */
    tryAnswer(text) {
        const explicit = this.answerTarget;
        if (explicit !== undefined) {
            if (!this.hasPendingQuestion(explicit)) {
                this.answerTarget = undefined;
            }
            else if (text === '') {
                return false;
            }
            else {
                return this.answerQuestion(explicit, text);
            }
        }
        const currentId = this.getSessionRecord()?.sessionId;
        if (currentId !== undefined && text !== '') {
            return this.answerQuestion(currentId, text);
        }
        return false;
    }
    /** 回放指定会话挂起的审批；没有挂起项时返回 false */
    replayApproval(sessionId) {
        return this.interactions?.replayApproval(sessionId) ?? false;
    }
    /** 回放指定会话挂起的提问；没有挂起项时返回 false */
    replayQuestion(sessionId) {
        return this.interactions?.replayQuestion(sessionId) ?? false;
    }
    /** 把可重试失败交给失败卡片通道；未启用或没有原文时返回 false */
    offerRetry(record, failure, retries) {
        return this.interactions?.offerRetry(record.sessionId, record.lastPrompt, failure, retries) ?? false;
    }
    /**
     * 执行需要二次确认的命令动作。
     *
     * 无会话可误伤时直接执行；有会话时先发确认卡，卡片发不出去或点确认前会话变了
     * 都不执行动作。
     */
    async confirmAction(action, run) {
        const currentId = this.currentSessionId();
        const risky = currentId !== undefined || (action === 'reset-all' && this.size > 0);
        const interactions = this.interactions;
        if (interactions === undefined || !risky)
            return run();
        interactions.offerConfirmation(action, async () => {
            if (currentId !== undefined && this.currentSessionId() !== currentId) {
                return '⚠️ 当前会话已变化，重新发一次命令。';
            }
            return run();
        });
        return;
    }
    hasPendingQuestion(sessionId) {
        return this.interactions?.hasPendingQuestion(sessionId) ?? false;
    }
    answerQuestion(sessionId, text) {
        return this.interactions?.answerQuestion(sessionId, text) ?? false;
    }
    /**
     * `/to <会话> -- <文本>`：向指定会话发 prompt，或在它等答案时提交答案。
     *
     * 目标还没打开时先按 id 打开，走 `/sessions resume` 同一条路；只是不把指针挪过去，
     * 回复别的会话不改「当前会话」。打开失败如实报错，绝不 create。
     */
    async sendTo(sessionId, text) {
        const body = text.trim();
        // 归档是界面上已有的状态，/to 不替人改它：已归档的会话直接拒发，
        // 要不要接回来由 /sessions unarchive 决定
        if (this.host.archivedSessionIds().has(sessionId)) {
            return { ok: false, reason: 'archived', sessionId };
        }
        let record = this.findAttachedRecord(sessionId);
        if (record) {
            this.touch(record);
        }
        else {
            // 回复是使用方明确要做的动作，不该先让他去 `/sessions resume` 走一趟：
            // 目标只在磁盘上也照样接回来，只是不把它变成当前会话。
            const opened = await this.switchSession(sessionId, { openOnly: true });
            if (!opened.ok) {
                const message = opened.message === undefined ? {} : { message: opened.message };
                switch (opened.reason) {
                    case 'not-found':
                        return { ok: false, reason: 'not-found', sessionId };
                    case 'archived':
                        return { ok: false, reason: 'archived', sessionId };
                    case 'locked':
                        return { ok: false, reason: 'locked', sessionId };
                    default:
                        return { ok: false, reason: 'failed', sessionId, ...message };
                }
            }
            record = this.findBySessionId(sessionId);
            if (!record)
                return { ok: false, reason: 'failed', sessionId };
        }
        if (this.hasPendingQuestion(sessionId)) {
            if (body === '') {
                this.answerTarget = sessionId;
                this.logger.info(`qqterm: answer mode armed sessionId=${sessionId}`);
                return { ok: true, kind: 'answer-mode', sessionId };
            }
            if (this.answerQuestion(sessionId, body))
                return { ok: true, kind: 'answered', sessionId };
            return { ok: false, reason: 'failed', sessionId, message: '答案解析失败' };
        }
        if (body === '')
            return { ok: false, reason: 'empty', sessionId };
        let submitted;
        try {
            submitted = await this.submitPrompt(record, body);
        }
        catch (err) {
            const message = errorText(err);
            this.logger.warn(`/to prompt failed: sessionId=${sessionId} err=${message}`);
            return { ok: false, reason: 'failed', sessionId, message };
        }
        this.logger.info(`prompt sent via /to: sessionId=${sessionId} placement=${submitted.placement}`);
        if (submitted.placement === 'started')
            return { ok: true, kind: 'sent', sessionId };
        return { ok: true, kind: submitted.placement, sessionId, messageId: submitted.messageId };
    }
    /**
     * 重发当前会话或指定会话最近一条用户消息（`/retry` 与失败卡片的「重发」共用）。
     *
     * 宿主没有「重跑已结束一轮」的 API：只能靠记住的原文再开一轮，历史里因此会
     * 多出一条相同的用户消息——这是换取「不重打原文就能再试一次」的既定代价。
     * 卡片传入失败时留档的原文；不传时取会话当前的 lastPrompt。
     */
    async retryLastPrompt(sessionId, promptOverride) {
        const record = sessionId === undefined ? this.getSessionRecord() : this.findBySessionId(sessionId);
        if (!record)
            return { ok: false, reason: 'no-session' };
        const prompt = promptOverride ?? record.lastPrompt;
        if (prompt === undefined || prompt.trim() === '')
            return { ok: false, reason: 'no-prompt' };
        let submitted;
        try {
            submitted = await this.submitPrompt(record, prompt);
        }
        catch (err) {
            const message = errorText(err);
            this.logger.warn(`/retry prompt failed: sessionId=${record.sessionId} err=${message}`);
            return { ok: false, reason: 'failed', message };
        }
        this.logger.info(`prompt resent: sessionId=${record.sessionId} placement=${submitted.placement}`);
        return { ok: true, sessionId: record.sessionId, ...submitted };
    }
    /**
     * `/new <提示词>`：开新会话并把提示词作为第一条消息发出去。
     *
     * 走普通入站消息同一条路：原文留在 `lastPrompt`（轮次失败后的「重发」要用），
     * `followup` 写进宿主的 next-turn inbox。建树回执等创建事实不在这里发，也不挂到
     * 记录上：随结果交给命令并入同一条回执，下一条普通消息不会重复发。
     */
    async promptNewSession(prompt) {
        const opened = await this.getOrCreateResult();
        const record = opened.record;
        // 会话已经建好：提示词发不出去只说这一句，不能让回执报「没能开启会话」
        let promptError;
        try {
            await this.submitPrompt(record, prompt);
        }
        catch (err) {
            promptError = errorText(err);
            this.logger.warn(`prompt with /new failed: sessionId=${record.sessionId} err=${promptError}`);
        }
        this.logger.info(`prompt sent with /new: sessionId=${record.sessionId}`);
        return {
            sessionId: record.sessionId,
            ...(opened.worktreeReceipt === undefined ? {} : { worktreeReceipt: opened.worktreeReceipt }),
            ...(opened.teamError === undefined ? {} : { teamError: opened.teamError }),
            ...(opened.settingWarning === undefined ? {} : { settingWarning: opened.settingWarning }),
            ...(promptError === undefined ? {} : { promptError }),
        };
    }
    /**
     * `/new --background`：另开一条会话并把提示词发出去，不接管当前聊天。
     *
     * 与 `/new <提示词>` 的区别只有不动当前指针与聊天工作区：这条会话只进已获取
     * 集合，输出、提问、审批照样回 QQ（带 `#短id` 署名），切过去用 `/sessions resume`。
     * 无会话时设的模型 / 强度 / preset / 权限和前台一样用上，但不消费——它们仍是
     * 这个聊天的当前值；`/worktree`、`/team` 的开关只作用于这条新会话，建好后
     * 自己复位。回执交给命令。
     */
    /**
     * `/new` 受理：解析工作区、建树预检、清指针/写落点，并落显式旗标。
     *
     * 解析与预检都在动指针之前完成：目标写错或建不了树时不丢当前会话；建树预检
     * 失败按建树失败抛给调用方（与真正建树同一种错误）。成功后才清指针。
     */
    async beginNewSession(input) {
        const key = this.sessionKey();
        const wantsWorktree = input.worktree || this.pendingSession.worktree;
        let workspace;
        let directory;
        if (input.arg !== '') {
            const resolved = this.resolveWorkspace(input.arg);
            if (!resolved.ok)
                return { ok: false, workspace: resolved };
            workspace = resolved;
            directory = resolved.path;
        }
        else if (wantsWorktree) {
            const info = await this.chatWorkspaceInfo();
            if (info !== undefined) {
                directory = info.path;
                workspace = { ok: true, title: info.title, path: info.path, isNew: false };
            }
        }
        if (wantsWorktree && directory !== undefined && !this.worktreeAvailableAt(directory)) {
            throw new WorktreeError('create', WORKTREE_NOT_REPO_REASON);
        }
        this.clearCurrent(key);
        if (workspace !== undefined && workspace.ok && input.arg !== '') {
            this.setChatDir(workspace.path);
            this.logger.info(`chat workspace changed: dir=${workspace.path}`);
        }
        if (input.worktree)
            this.pendingSession.worktree = true;
        if (input.team)
            this.pendingSession.team = true;
        this.logger.info(`new session: key=${key} (current cleared; previously acquired sessions stay live)`);
        return { ok: true, ...(workspace === undefined ? {} : { workspace }) };
    }
    async startBackgroundSession(input) {
        const key = this.sessionKey();
        // 后台也是新会话：开关与无会话时设的当前值都用上
        const worktree = input.worktree || this.pendingSession.worktree;
        const team = input.team || this.pendingSession.team;
        let workspace;
        let directory;
        if (input.arg !== '') {
            const resolved = this.resolveWorkspace(input.arg);
            if (!resolved.ok)
                return { ok: false, reason: 'workspace', workspace: resolved };
            workspace = resolved;
            directory = resolved.path;
        }
        else {
            const info = await this.chatWorkspaceInfo();
            directory = info?.path ?? '';
            if (directory === '')
                return { ok: false, reason: 'no-workspace' };
            if (worktree && info !== undefined) {
                workspace = { ok: true, title: info.title, path: info.path, isNew: false };
            }
        }
        if (worktree && !this.worktreeAvailableAt(directory)) {
            throw new WorktreeError('create', WORKTREE_NOT_REPO_REASON);
        }
        const sessionId = mintSessionId();
        // preset 在组合时先用上
        const persistedPreset = await this.resolvePersistedPreset(sessionId);
        const presetId = this.pendingSession.preset ?? persistedPreset;
        const composed = await this.composePreset(presetId);
        mkdirSync(directory, { recursive: true });
        const created = await this.spawnSession(key, sessionId, directory, composed.agentPreset, composed.setup, worktree);
        // 后台不走 setCurrent：开关在这里消费，只对刚建好的这一条会话有效
        this.pendingSession.worktree = false;
        this.pendingSession.team = false;
        // 失败不取消会话，由回执说明
        const teamError = team ? await this.enableTeam(created.agent, key) : undefined;
        // 模型 / 强度 / 权限和前台一样在建会话后落地；pending 不消费——它们仍是
        // 这个聊天的当前值，接上会话（setCurrent）才清。失败在回执里说一句。
        const settingWarning = await this.applyPendingSettings(created.agent, key);
        const record = {
            sessionKey: key,
            sessionId,
            agent: created.agent,
            handle: created.handle,
            ...(composed.agentPreset ? { agentPreset: composed.agentPreset } : {}),
        };
        this.records.set(sessionId, record);
        // 挂到工作区以便侧栏可见；指针与聊天工作区都不动，切过去才成为当前会话
        const attachCwd = this.headerCwd(created.agent) ?? directory;
        if (attachCwd)
            void this.host.attachSessionToWorkspace(sessionId, attachCwd);
        // 会话已经建好：提示词发不出去只说这一句，回执照给短 id
        let promptError;
        try {
            await this.submitPrompt(record, input.prompt);
        }
        catch (err) {
            promptError = errorText(err);
            this.logger.warn(`background prompt failed: sessionId=${sessionId} err=${promptError}`);
        }
        this.logger.info(`background session started: sessionId=${sessionId} dir=${created.directory} worktree=${worktree}`);
        const receipt = created.worktree !== undefined
            ? {
                baseCommit: created.worktree.tree.baseCommit,
                ...(created.worktree.parent === undefined ? {} : { parent: created.worktree.parent }),
            }
            : undefined;
        return {
            sessionId,
            ...(workspace === undefined ? {} : { workspace }),
            ...(receipt === undefined ? {} : { worktreeReceipt: receipt }),
            ...(teamError === undefined ? {} : { teamError }),
            ...(settingWarning === undefined ? {} : { settingWarning }),
            ...(promptError === undefined ? {} : { promptError }),
        };
    }
    /**
     * 该聊天当前所在的工作目录（内存态，唯一来源）。
     *
     * 初值在构造时取宿主默认工作区；建会话、切换会话、`/new --dir <工作区>` 会覆盖它。
     * 运行期 `cd` 不改它（那只动会话的运行目录）。这里不回退会话 header /
     * 持久化记录 / 默认工作区。
     */
    chatDirectory() {
        return this.chatDir;
    }
    /**
     * 工作区的归属目录：链接工作树里的路径取主仓库根，其它原样返回。
     *
     * 只在写落点前用一次（读回已存的 prefs、`/new --dir <路径>`），以及 `/sessions` 比会话用。
     * 树是会话的运行目录，不是工作区：一旦写进落点，新会话的 header.cwd 就变成
     * 树路径，凭空长出一个以树名命名的工作区。
     */
    workspaceDirOf(directory) {
        return worktreeSourceRoot(directory) ?? directory;
    }
    /**
     * 覆盖聊天工作目录并落盘（启动时优先读回的记忆）。
     *
     * 内存仍是唯一读写来源；磁盘只做镜像，值没变不写。存工作区目录（下一会话的
     * 落点），不存会话的运行目录；树路径由 {@link workspaceDirOf} 归一。
     */
    setChatDir(directory) {
        if (this.chatDir === directory)
            return;
        this.chatDir = directory;
        this.prefs.setDirectory(this.sessionKey(), directory);
    }
    /** 某个 agent 所属会话当前的工作目录（交付物投递、`/get` 相对路径的基准） */
    directoryForAgent(agent) {
        const record = this.findByAgent(agent);
        if (!record)
            return undefined;
        return this.host.sessionDirectory(record.sessionId);
    }
    /**
     * 某个会话的工作目录（`/diff #<会话>` 的仓库查找起点）。
     *
     * 已获取的会话按记录取运行目录，工作树里的会话拿到的是树路径；冷会话只能按
     * 宿主会话摘要的 `cwd`（创建时的工作区），不凭空猜树。
     */
    async directoryForSession(sessionId) {
        const record = this.findBySessionId(sessionId);
        if (record !== undefined)
            return this.host.sessionDirectory(record.sessionId);
        const sessions = await this.host.listSessions();
        return sessions.find((session) => session.id === sessionId)?.cwd;
    }
    // ── 会话管理（列表 / 恢复 / 归档 / 取消归档，/sessions 命令用） ──
    /**
     * 这个聊天当前的工作目录（`/get`、`/ls` 的相对路径基准）。
     *
     * 取会话的 live 目录：工作树里的会话就是树路径，运行期 cd 也跟着变。
     * `/status` 要的是工作区，见 {@link chatWorkspaceInfo}。
     */
    async currentWorkspaceInfo() {
        // 运行目录偏离会话自己的工作区（cd、或会话落在树里）时按运行目录算，树里的
        // `/get a.txt` 才不会指到主仓库去；没偏离就以落点为准——`/new --dir <工作区>` 之后、
        // 下一条消息之前，基准已经是新工作区
        const record = this.currentRecord();
        const live = record === undefined ? undefined : this.host.sessionDirectory(record.sessionId);
        const workspace = record === undefined ? undefined : this.headerCwd(record.agent);
        const directory = live !== undefined && (workspace === undefined || !samePath(live, workspace))
            ? live
            : this.chatDirectory();
        return this.workspaceInfoOf(directory);
    }
    /**
     * 这个聊天当前的工作区（`/status` 的工作区行）。
     *
     * 工作区是会话创建时的目录（header.cwd）：工作树里的会话活在树里，工作区仍是
     * 主仓库，与 `/sessions` 的分组同一来源。没有会话时就是聊天工作目录，也就是
     * 下一条消息建会话的地方。
     *
     * `branch` 是「这个工作区目录」的当前分支，不是会话运行目录的：树会话的分支由
     * `/status` 的工作树行给。非 Git 仓库、detached HEAD 或读不到时省略。
     */
    async chatWorkspaceInfo(sessionId) {
        const record = sessionId === undefined ? this.currentRecord() : this.findBySessionId(sessionId);
        const directory = record === undefined
            ? this.chatDirectory()
            : this.workspaceDirOf(this.headerCwd(record.agent) ?? this.chatDirectory());
        const info = this.workspaceInfoOf(directory);
        // 目录已不存在时不再白跑一次 git：headOf 只会失败
        const branch = info.missing ? undefined : (await this.host.headOf(info.path))?.branch;
        return branch === undefined ? info : { ...info, branch };
    }
    /** 目录对应的工作区：有 registry 用它的标题，没有就只给路径（不拿末段目录名冒充） */
    workspaceInfoOf(directory) {
        const info = this.host.workspaceList().find((item) => samePath(item.path, directory));
        if (info)
            return { title: info.title, path: info.path, missing: !isDirectory(info.path) };
        const title = this.workspaceRegistryAvailable() ? basename(directory) : '';
        return { title, path: directory, missing: !isDirectory(directory) };
    }
    /**
     * 部署里是否有 workspaceRegistry（决定工作区名、置顶 / 归档）。
     *
     * 没有这个服务时列表仍按目录路径分组，但组标题只有路径；归档子命令按未知
     * 子命令处理，也不能按名字新建会话。
     */
    workspaceRegistryAvailable() {
        return this.host.workspaceRegistry() !== undefined;
    }
    /** 宿主工作区清单（`/new --dir <工作区>` 匹配用） */
    listWorkspaceInfos() {
        return this.host.workspaceList().map((item) => ({
            title: item.title,
            path: item.path,
            missing: !isDirectory(item.path),
        }));
    }
    /**
     * 解析工作区参数：宿主工作区的标题、目录名（大小写不敏感，支持唯一前缀）
     * 或绝对路径。
     *
     * 只做解析与目录校验，不看会话状态、不写任何记录。`/new --dir <工作区>` 要先用它
     * 验一遍：路径写错不该把当前会话弄丢。
     *
     * @param arg 工作区标题 / 目录名 / 绝对路径
     */
    resolveWorkspace(arg) {
        const target = arg.trim();
        if (target === '')
            return { ok: false, reason: 'not-found', arg: target };
        let path;
        let title;
        let isNew = false;
        if (isAbsolute(target)) {
            // 工作树路径不是工作区：会话总从主仓库开新树，报给用户的也按主仓库算
            path = this.workspaceDirOf(resolve(target));
            const known = this.listWorkspaceInfos().find((item) => samePath(item.path, path));
            title = known?.title ?? basename(path);
            isNew = known === undefined;
        }
        else if (!this.workspaceRegistryAvailable()) {
            // 没有 registry 就没有工作区名可匹配：只认绝对路径
            return { ok: false, reason: 'unavailable', arg: target };
        }
        else {
            const picked = matchWorkspace(this.listWorkspaceInfos(), target);
            if ('error' in picked)
                return picked.error;
            path = picked.workspace.path;
            title = picked.workspace.title;
        }
        if (!isDirectory(path))
            return { ok: false, reason: 'missing', path };
        return { ok: true, title, path, isNew };
    }
    /**
     * 改这个聊天的工作区（下一个会话落在哪个目录）。
     *
     * 只覆盖内存里的工作目录，等下一个会话创建时生效；当前已获取的会话不受影响。
     *
     * @param arg 工作区标题 / 目录名 / 绝对路径
     */
    async changeChatWorkspace(arg) {
        const resolved = this.resolveWorkspace(arg);
        if (!resolved.ok)
            return resolved;
        this.setChatDir(resolved.path);
        this.logger.info(`chat workspace changed: dir=${resolved.path}`);
        return resolved;
    }
    /** 置顶 / 取消置顶一个工作区；置顶顺序由 listWorkspaceGroups 带入展示 */
    setWorkspacePinned(workspaceId, pinned) {
        this.prefs.setWorkspacePinned(workspaceId, pinned);
    }
    /**
     * `/sessions` 列清单与按 id 解析目标共用的可见会话集合。
     *
     * 与 Web 的列表口径一致：live 会话全部可见，cold 会话只留带 cwd 的，
     * blank 会话只留当前打开的那个；子会话不单独列出。
     */
    async listVisibleSessions() {
        const currentId = this.currentSessionId(this.sessionKey());
        const all = await this.host.listSessions();
        return all
            .filter((session) => session.origin !== 'subagent')
            .filter((session) => session.live || session.cwd !== undefined)
            .filter((session) => !session.blank || session.id === currentId);
    }
    /**
     * 按宿主的 workspace 分组列出全部会话（`/sessions`）。
     *
     * 与 Web 侧栏同一口径：分组只认 registry 的 `sessionIds` 记账，记账之外
     * （哪怕 cwd 正好落在某个工作区）一律进「未分组」；可见性只保留 live 或
     * 带 cwd 的 cold 会话，blank 会话只留当前那个。数据字段来自 sessionQuery。
     *
     */
    async listWorkspaceGroups() {
        const key = this.sessionKey();
        const currentId = this.currentSessionId(key);
        const archived = this.host.archivedSessionIds();
        const pinned = this.host.pinnedSessionIds();
        const workspacePinList = this.prefs.getWorkspacePins();
        const workspacePins = new Set(workspacePinList);
        const pinRank = new Map(workspacePinList.map((id, index) => [id, index]));
        /** 置顶组按置顶先后（最近置顶在前）排，其余保持宿主顺序 */
        const withPinsFirst = (list) => list
            .map((group, index) => ({ group, index }))
            .sort((left, right) => {
            const leftRank = left.group.pinned ? pinRank.get(left.group.id) ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
            const rightRank = right.group.pinned ? pinRank.get(right.group.id) ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
            return (leftRank - rightRank) || (left.index - right.index);
        })
            .map(({ group }) => group);
        const sessions = (await this.listVisibleSessions())
            .sort((a, b) => (b.updatedAt - a.updatedAt) || (a.id < b.id ? -1 : 1));
        // 标题与工作树要读会话日志，命令算定当前页后按页补全；列表本身只带不读日志的字段
        const ids = sessions.map((session) => session.id);
        const liveJobs = await this.loadLiveJobCounts(ids.filter((id) => this.records.has(id)));
        const asEntry = (session, workspace) => {
            const record = this.records.get(session.id);
            return {
                id: session.id,
                createdAt: session.createdAt,
                updatedAt: session.updatedAt,
                current: session.id === currentId,
                live: session.live,
                running: record?.agent.status === 'running',
                liveJobs: liveJobs.get(session.id) ?? 0,
                runningChildren: runningDescendantCount(session.id, this.agents),
                isSeeded: session.isSeeded,
                archived: archived.has(session.id),
                workspace,
            };
        };
        // 没有 registry 时不按会话记账分组：按会话所在目录聚合，组标题只有路径
        if (!this.workspaceRegistryAvailable()) {
            const groups = [];
            const byPath = new Map();
            for (const session of sessions) {
                const dir = (session.cwd ?? '').trim();
                // Windows 大小写不敏感；其它平台保留原样，避免合并仅大小写不同的目录
                const folded = process.platform === 'win32' ? dir.toLowerCase() : dir;
                const key = dir === '' ? 'ungrouped' : `path:${folded}`;
                let group = byPath.get(key);
                if (group === undefined) {
                    group = dir === ''
                        ? { id: 'ungrouped', title: '未分组', path: '', missing: false, sessions: [] }
                        : { id: key, title: '', path: dir, missing: !isDirectory(dir), sessions: [], pinned: workspacePins.has(key) };
                    byPath.set(key, group);
                    groups.push(group);
                }
                group.sessions.push(asEntry(session, group.title));
            }
            return withPinsFirst(groups);
        }
        const byId = new Map(sessions.map((session) => [session.id, session]));
        const pinOrder = [...pinned];
        const orderOf = (id) => {
            const pinnedAt = pinOrder.indexOf(id);
            return pinnedAt === -1 ? Number.MAX_SAFE_INTEGER : pinnedAt;
        };
        const groups = [];
        const consumed = new Set();
        for (const workspace of this.host.workspaceList()) {
            // 与 Web 一致：只认 registry 记账，不再按 cwd 兜底归组
            const merged = workspace.sessionIds
                .filter((id) => !consumed.has(id))
                .map((id) => byId.get(id))
                .filter((session) => session !== undefined);
            for (const session of merged)
                consumed.add(session.id);
            merged.sort((left, right) => {
                const pin = orderOf(left.id) - orderOf(right.id);
                if (pin !== 0)
                    return pin;
                // 与 Web 侧栏默认排序一致：最近人类消息时间倒序，同时间按 id 升序
                const recency = right.updatedAt - left.updatedAt;
                return recency !== 0 ? recency : left.id < right.id ? -1 : 1;
            });
            groups.push({
                id: workspace.id,
                title: workspace.title,
                path: workspace.path,
                missing: !isDirectory(workspace.path),
                sessions: merged.map((session) => asEntry(session, workspace.title)),
                pinned: workspacePins.has(workspace.id),
            });
        }
        const ungrouped = sessions.filter((session) => !consumed.has(session.id));
        if (ungrouped.length > 0) {
            groups.push({
                id: 'ungrouped',
                title: '未分组',
                path: '',
                missing: false,
                sessions: ungrouped.map((session) => asEntry(session, '未分组')),
            });
        }
        return withPinsFirst(groups);
    }
    /** 给列表条目补标题（供 /diff、/pull、/to 等按目标读取标题用） */
    async fillSessionTitles(entries) {
        const missing = entries.filter((entry) => entry.title === undefined);
        if (missing.length === 0)
            return;
        const titles = await this.loadSessionTitles(missing.map((entry) => entry.id));
        for (const entry of missing) {
            const title = titles.get(entry.id);
            if (title !== undefined)
                entry.title = title;
        }
    }
    /** 给当前页的列表条目补标题与工作树标记；标题要读日志，只为会展示的行付代价 */
    async fillSessionDetails(entries) {
        const titleIds = entries.filter((entry) => entry.title === undefined).map((entry) => entry.id);
        const worktreeIds = entries.filter((entry) => entry.worktree === undefined).map((entry) => entry.id);
        if (titleIds.length === 0 && worktreeIds.length === 0)
            return;
        const [titles, worktrees] = await Promise.all([
            titleIds.length === 0 ? new Map() : this.loadSessionTitles(titleIds),
            worktreeIds.length === 0 ? new Map() : this.loadSessionWorktrees(worktreeIds),
        ]);
        for (const entry of entries) {
            const title = titles.get(entry.id);
            if (entry.title === undefined && title !== undefined)
                entry.title = title;
            const worktree = worktrees.get(entry.id);
            if (entry.worktree === undefined && worktree !== undefined)
                entry.worktree = worktree;
        }
    }
    /** 批量读会话标题（宿主的批量入口；缺失或失败按查不到处理） */
    async loadSessionTitles(ids) {
        if (ids.length === 0)
            return new Map();
        try {
            return await this.host.sessionTitles(ids);
        }
        catch (err) {
            this.logger.warn(`session titles batch failed: ${errorMessage(err)}`);
            return new Map();
        }
    }
    /**
     * 批量读「有没有工作树」：已获取会话读进程内投影，冷会话交给宿主批量入口。
     * 宿主尚未提供批量入口时退回逐会话读取保持行为；查不到就不标。
     */
    async loadSessionWorktrees(ids) {
        const result = new Map();
        const pending = [];
        for (const id of ids) {
            const record = this.records.get(id);
            if (record !== undefined) {
                result.set(id, this.worktreeCreations(record.agent).length > 0);
            }
            else {
                pending.push(id);
            }
        }
        if (pending.length === 0)
            return result;
        try {
            const found = await this.host.sessionWorktrees(pending);
            for (const [id, value] of found)
                result.set(id, value);
        }
        catch (err) {
            this.logger.warn(`session worktrees batch failed: ${errorMessage(err)}`);
        }
        return result;
    }
    /**
     * 批量读会话名下的后台任务数。宿主提供批量入口时只问一次；未提供时退回
     * 逐会话安全调用，保持旧宿主可用。
     */
    loadLiveJobCounts(ids) {
        const counts = new Map();
        if (ids.length === 0)
            return counts;
        try {
            const found = this.host.liveJobCounts(ids);
            for (const id of ids)
                counts.set(id, found.get(id) ?? 0);
        }
        catch (err) {
            this.logger.warn(`live job counts batch failed: ${errorMessage(err)}`);
        }
        return counts;
    }
    /**
     * 启动时把上次的会话接回来（网关在 QQ ready 后调用，失败不抛出）。
     *
     * 不接的话，重启后 record 为空、prefs 指针还在：`/status` 说「未建立」、
     * `/model` 说「没有会话」，可下一条普通消息又能接回旧会话——同一件事两种
     * 说法。接回之后「有会话」与「有 record」始终同真同假，不需要再为中间态
     * 设计任何一种展示分支。
     *
     * 走 getOrCreate 而不是裸 resume：它自带 singleflight，启动瞬间正好来消息
     * 也只会 resume 一次。
     */
    async restoreCurrentSession() {
        const key = this.sessionKey();
        const sessionId = this.prefs.getSessionId(key);
        if (sessionId === undefined)
            return { kind: 'none' };
        // 盘上已经没有了就别试：resume 失败后宿主也不会允许重建，白跑一趟。
        // 指针一并清掉：留着会让 `/sessions` 把死会话当冷行列出来，
        // 点「恢复当前」又只会报没有匹配的会话。目录保留，下一条消息仍落在上次工作区。
        if ((await this.host.sessionExists(sessionId).catch(() => undefined)) === false) {
            this.prefs.clearSessionId(key);
            this.logger.info(`启动恢复跳过：会话已不存在，已清除指针 sessionId=${sessionId}`);
            return { kind: 'none' };
        }
        // 归档的会话会被宿主的 `agent/pre-step` 闸门拒绝：接回只会让 `/status` 说有会话、
        // 发消息却不动。与「盘上已无」同一条路清掉指针，目录保留。
        if (this.host.archivedSessionIds().has(sessionId)) {
            this.prefs.clearSessionId(key);
            this.logger.info(`启动恢复跳过：会话已归档，已清除指针 sessionId=${sessionId}`);
            return { kind: 'none' };
        }
        try {
            await this.getOrCreate();
        }
        catch (err) {
            const message = errorText(err);
            const locked = err?.name === 'SessionAlreadyOwnedError'
                || /already ?owned|ownership|write handle/i.test(message);
            this.logger.warn(`启动恢复会话失败: sessionId=${sessionId} err=${message}`);
            return { kind: 'failed', sessionId, locked, message };
        }
        this.logger.info(`启动已恢复会话: sessionId=${sessionId}`);
        return { kind: 'ok', sessionId };
    }
    /**
     * 把当前 chat 切到指定会话（接上历史继续）。
     *
     * 只改 current 指针：旧会话不 cancel、不 dispose、不退出已获取集合，仍继续
     * 把输出发回 QQ（带 `#短id`）。目标已在内存里就直接接上；不在就 `agents.get`
     * 拿 live agent，拿不到才 `agents.resume`。**resume 失败只报错，不 create**。
     * `openOnly` 只把人接进已获取集合，指针留在原处（`/to` 用）。
     *
     * 目标若已归档，先取消归档再恢复：归档的会话会被宿主的 `agent/pre-step`
     * 闸门拒绝，「恢复」本来就意味着让它重新可用。
     *
     * @param sessionId 目标会话 id
     * @param options.openOnly 只接进已获取集合、不切指针（`/to` 用）
     */
    async switchSession(sessionId, options = {}) {
        const key = this.sessionKey();
        const openOnly = options.openOnly === true;
        // 归档即不可用：恢复前先取消归档，失败则如实报错（此时还没动映射）。
        // `/to` 不替人改归档状态，已归档就拒发，由人决定要不要接回来。
        const unarchived = this.host.archivedSessionIds().has(sessionId);
        if (unarchived && openOnly)
            return { ok: false, reason: 'archived' };
        if (unarchived) {
            const restored = await this.host.unarchiveSession(sessionId);
            if (!restored.ok) {
                this.logger.warn(`session resume refused: id=${sessionId} 取消失败=${restored.reason}`);
                return {
                    ok: false,
                    reason: 'failed',
                    message: restored.reason === 'unavailable'
                        ? '该会话已归档，取消归档失败: 当前部署不支持取消归档'
                        : `该会话已归档，取消归档失败: ${restored.message ?? restored.reason ?? '未知原因'}`,
                };
            }
        }
        const wasCurrent = this.currentSessionId(key) === sessionId;
        // 已经获取过：只把指针挪过去，不动 agent 生命周期
        const existing = this.findBySessionId(sessionId);
        if (existing) {
            this.touch(existing);
            if (!openOnly) {
                this.setCurrent(key, sessionId);
                this.setChatDir(this.headerCwd(existing.agent) ?? this.host.sessionDirectory(sessionId) ?? this.chatDir);
            }
            this.logger.info(`session switched (already acquired): key=${key} sessionId=${sessionId}`);
            return wasCurrent
                ? (unarchived ? { ok: true, reason: 'same', unarchived: true } : { ok: true, reason: 'same' })
                : (unarchived ? { ok: true, unarchived: true } : { ok: true });
        }
        let agent;
        let handle;
        let agentPreset;
        const live = this.agents.get(sessionId);
        if (live) {
            agent = live;
            agentPreset = await this.resolvePersistedPreset(sessionId);
        }
        else {
            // 存在性求证：live agent 已经在上面接住了，走到这里只能从盘上恢复。
            // undefined = 宿主没有 stat 能力，按存在处理（交给 resume 判定）
            const exists = await this.host.sessionExists(sessionId);
            if (exists === false)
                return { ok: false, reason: 'not-found' };
            const presetId = await this.resolvePersistedPreset(sessionId);
            const composed = await this.composePreset(presetId);
            agentPreset = composed.agentPreset;
            try {
                // 与核心一致：agentOptions 读部署默认值，会话自己的选择由宿主回放优先
                const resumeOptions = this.agentOptionsFor();
                const resumed = await this.agents.resume({
                    resumeSessionId: sessionId,
                    agentOptions: resumeOptions,
                    ...(composed.setup ? { setup: composed.setup } : {}),
                });
                agent = resumed.agent;
                handle = resumed;
                try {
                    // 树被归档清理删掉时在切换阶段就重建，别把会话接回一个不存在的目录
                    await this.restoreWorktree(agent, this.host.sessionDirectory(sessionId) ?? this.chatDirectory());
                }
                catch (err) {
                    await handle.dispose().catch(() => { });
                    return { ok: false, reason: 'failed', message: errorText(err) };
                }
            }
            catch (err) {
                const raw = errorText(err);
                const locked = err?.name === 'SessionAlreadyOwnedError'
                    || /already ?owned|ownership|write handle/i.test(raw);
                this.logger.warn(`session switch failed: key=${key} target=${sessionId} err=${raw}`);
                return locked
                    ? { ok: false, reason: 'locked' }
                    : { ok: false, reason: 'failed', message: raw };
            }
        }
        const directory = this.host.sessionDirectory(sessionId) ?? this.chatDirectory();
        const record = {
            sessionKey: key,
            sessionId,
            agent,
            ...(handle ? { handle } : {}),
            ...(agentPreset ? { agentPreset } : {}),
        };
        this.records.set(sessionId, record);
        if (!openOnly) {
            this.setCurrent(key, sessionId);
            this.setChatDir(this.headerCwd(agent) ?? directory);
        }
        // 挂工作区用 header.cwd（工作树会话即主仓库根），传运行期目录（树路径）会凭空长出一个以树名命名的工作区
        const attachCwd = this.headerCwd(agent) ?? directory;
        if (attachCwd)
            void this.host.attachSessionToWorkspace(sessionId, attachCwd);
        this.logger.info(`session switched: key=${key} sessionId=${sessionId} acquired=${handle ? 'owned' : 'borrowed'}`);
        return wasCurrent
            ? (unarchived ? { ok: true, reason: 'same', unarchived: true } : { ok: true, reason: 'same' })
            : (unarchived ? { ok: true, unarchived: true } : { ok: true });
    }
    /**
     * 会话被外部归档后的收尾：清掉所有指向它的指针，并摘掉本进程内的记录。
     *
     * 归档是宿主的决定，qqterm 只撤销「这个聊天还挂在它上面」：指针留着会让
     * `/status` 把它当当前会话，而它已经不能再生成。agent 的释放与归档自己那条
     * 路一致——归档的会话不该继续由本进程持有。
     *
     * 同步部分（清指针、摘记录、cancel）先做完，dispose 在后台跑完；调用方
     * 可以 await，事件监听器不 await。
     *
     * @param sessionId 新近归档的会话 id
     */
    async handleSessionArchived(sessionId) {
        const keys = new Set(this.currentByKey.keys());
        for (const [key] of this.prefs.sessionIdEntries())
            keys.add(key);
        let cleared = 0;
        for (const key of keys) {
            if (this.currentSessionId(key) !== sessionId)
                continue;
            this.clearPointer(key);
            cleared += 1;
        }
        const record = this.records.get(sessionId);
        this.logger.info(`session archived externally: id=${sessionId} pointers=${cleared} acquired=${record !== undefined}`);
        if (record)
            await this.dropRecord(record, { cancel: true, dispose: true });
    }
    /**
     * 归档指定会话（从 Web 侧栏与 `/sessions` 列表隐藏，日志保留，可取消归档）。
     *
     * 编排顺序有讲究：
     *   1. 先释放本进程内指向它的 agent（正在生成的先 cancel）。宿主的归档闸门会
     *      检查 `workspace/session-activity`，自己的 agent 还活着就会被判成活跃；
     *   2. 再调宿主归档（带 stopActivity，顺带停掉 Web 侧可能还在跑的工作）；
     *   3. 归档成功后把仍指向它的 per-chat 映射换成新 id。归档的会话会被宿主的
     *      `agent/pre-step` 拒绝，聊天若继续挂在它上面就彻底不回话了。
     *
     * 归档失败时不动映射：聊天上下文保持原样，用户还能继续用。
     *
     * @param sessionId 待归档的会话 id
     */
    async archiveSession(sessionId) {
        if (this.host.archivedSessionIds().has(sessionId))
            return { ok: true, alreadyArchived: true };
        // 归档成功的回执要告诉用户「当前聊天已切到新会话」。归档后宿主会派发
        // `workspace/session-archived`，监听器可能先把指针清掉——按归档前的状态判断。
        const key = this.sessionKey();
        const wasCurrent = this.currentSessionId(key) === sessionId;
        // 1) 释放本进程内指向它的 agent（正在生成的先 cancel；借来的只能 cancel）
        const record = this.records.get(sessionId);
        if (record)
            await this.dropRecord(record, { cancel: true, dispose: true });
        // 2) 写宿主的归档集
        const outcome = await this.host.archiveSession(sessionId);
        if (!outcome.ok) {
            this.logger.warn(`session archive failed: id=${sessionId} reason=${outcome.reason ?? 'unknown'} ${outcome.message ?? ''}`);
            return outcome;
        }
        // 3) 清掉指向归档会话的映射，下一条消息落到全新会话
        let remapped = 0;
        if (wasCurrent) {
            remapped = 1;
            // 两处都只清指针：待定的建会话意图是用户在归档之前定的，跟归档无关
            this.clearCurrent(key);
        }
        this.logger.info(`session archived: id=${sessionId} remapped=${remapped}`);
        return {
            ok: true,
            ...(remapped > 0 ? { remapped } : {}),
        };
    }
    /**
     * 取消归档指定会话，让它重新出现在列表里、也能被恢复。
     *
     * 纯宿主状态操作：不碰进程内 agent，也不改 chat 映射（归档时已经改过了）。
     *
     * @param sessionId 待取消归档的会话 id
     */
    async unarchiveSession(sessionId) {
        const wasArchived = this.host.archivedSessionIds().has(sessionId);
        const outcome = await this.host.unarchiveSession(sessionId);
        if (!outcome.ok) {
            this.logger.warn(`session unarchive failed: id=${sessionId} reason=${outcome.reason ?? 'unknown'} ${outcome.message ?? ''}`);
            return outcome;
        }
        if (!wasArchived) {
            this.logger.info(`session unarchive skipped: id=${sessionId} not-archived`);
            return { ...outcome, notArchived: true };
        }
        this.logger.info(`session unarchived: id=${sessionId}`);
        return outcome;
    }
    /**
     * 摘掉一条已获取记录。
     *
     * dispose 只对 create/resume 拿到的 handle 可用；`agents.get()` 借来的 agent
     * 只能 cancel，不能替宿主 dispose。
     */
    async dropRecord(record, options = {}) {
        if (this.records.get(record.sessionId) === record)
            this.records.delete(record.sessionId);
        if (options.cancel)
            record.agent.cancel({ kind: 'user' });
        this.cancelPendingFor(record.sessionId);
        if (options.dispose && record.handle) {
            await record.handle.dispose().catch(() => { });
        }
    }
    /** 释放会话时统一清理其待答问题/待批审批/待确认重发，避免 pending 悬挂泄漏 */
    cancelPendingFor(sessionId) {
        if (this.answerTarget === sessionId)
            this.answerTarget = undefined;
        // 确认卡按聊天只留一张，会话一变就作废，免得点下去停掉别的会话
        this.interactions?.cancelPending(sessionId);
    }
    /**
     * 释放会话但保留宿主里的请求：挂起的提问 / 审批交回宿主其它通道。
     *
     * 重发卡片没有宿主等价物，只能清掉定时器；它不阻塞任何东西。
     */
    handoffPendingFor(sessionId) {
        if (this.answerTarget === sessionId)
            this.answerTarget = undefined;
        this.interactions?.handoffPending(sessionId);
    }
    /**
     * 渠道不可用（鉴权失效 / 网关永久断开）：释放全部持有的会话。
     *
     * 与 disposeAll 的差别是不 cancel、不 dispose：会话仍在宿主里跑，Web 端照常
     * 可见，只是插件不再持有、不再往 QQ 送（详见 outbound 的 findBySessionId）。
     * 当前会话指针一起清掉——渠道不自动恢复，重新扫码后由用户 `/sessions resume`
     * 接回，免得下次启动又自动接上一条连不上的连接。
     */
    releaseAll(reason) {
        const records = [...this.records.values()];
        this.records.clear();
        const keys = [...this.currentByKey.keys()];
        for (const key of keys)
            this.clearCurrent(key);
        this.interactions?.cancelConfirmation();
        for (const record of records)
            this.handoffPendingFor(record.sessionId);
        this.logger.warn(`qqterm: channel released (reason=${reason}, sessions=${records.length})`);
    }
    /**
     * 执行宿主斜杠命令。
     *
     * 只做机械部分：查登记簿确认命令可见、参数拼成一行、把 { kind, text } 原样交回。
     * 成败判定、文案主题、要不要先判 idle 都留给宿主与调用方——例如 /compact 的
     * "busy" 由宿主压缩锁自己判，插件不再前置检查 status（既假阳性又 TOCTOU，
     * 还与 Web 端行为不一致）。
     */
    async runHostCommand(sessionId, name, args = []) {
        const record = this.findBySessionId(sessionId);
        if (record === undefined)
            return { kind: 'unsupported' };
        const commands = this.commands;
        if (commands.find(record.sessionId, name) === undefined)
            return { kind: 'unsupported' };
        const line = args.length === 0 ? `/${name}` : `/${name} ${args.join(' ')}`;
        try {
            const executed = await commands.execute(record.sessionId, line, [], new AbortController().signal);
            if (executed === undefined)
                return { kind: 'unsupported' };
            const { kind, text } = executed.result;
            return text === undefined ? { kind } : { kind, text };
        }
        catch (err) {
            const message = errorMessage(err);
            this.logger.warn(`host command failed: name=${name} err=${message}`);
            return { kind: 'threw', message };
        }
    }
    /**
     * 插件卸载：有 handle 的 cancel + dispose；`agents.get()` 借来的只清引用，
     * 不替宿主决定生命周期。
     */
    async disposeAll() {
        const records = [...this.records.values()];
        this.records.clear();
        this.currentByKey.clear();
        this.interactions?.cancelConfirmation();
        const owned = [];
        for (const record of records) {
            if (record.handle) {
                // 自己创建的会话：卸载即结束，给挂起的提问 / 审批一个确定终态
                this.cancelPendingFor(record.sessionId);
                record.agent.cancel({ kind: 'user' });
                owned.push(record);
            }
            else {
                // 借来的会话：宿主还要继续用，只摘引用，阻塞式请求交回宿主
                this.handoffPendingFor(record.sessionId);
            }
        }
        await Promise.allSettled(owned.map((record) => record.handle.dispose()));
        this.logger.info(`all acquired sessions released (count=${records.length}, owned=${owned.length})`);
    }
    get size() {
        return this.records.size;
    }
}
/** 错误文案（日志用） */
function errorText(err) {
    return errorMessage(err);
}
/**
 * 两个路径是否指向同一目录。
 *
 * 会话 header 里的 cwd 由宿主原样保存（可能带尾分隔符、大小写与配置不同），
 * 直接字符串比较会把本工作区的会话漏掉；Windows 上大小写不敏感。
 * 空路径一律视为不匹配（`resolve('')` 会落到进程 cwd，误判成同一个目录）。
 */
function samePath(a, b) {
    if (a === '' || b === '')
        return false;
    const left = resolve(a).replace(/[\\/]+$/, '');
    const right = resolve(b).replace(/[\\/]+$/, '');
    return process.platform === 'win32'
        ? left.toLowerCase() === right.toLowerCase()
        : left === right;
}
/** 目录当前是否存在且真的是目录（工作区「missing-dir」提示用） */
function isDirectory(path) {
    if (path === '')
        return false;
    try {
        return statSync(path).isDirectory();
    }
    catch {
        return false;
    }
}
/**
 * 按标题 / 目录名匹配一个工作区。
 *
 * 大小写不敏感；先全等，没有全等才退到唯一前缀（和 `/sessions` 的 id 前缀同一
 * 手感）。标题一般是宿主按目录名自动生成的，但用户可能改过，所以目录名也算
 * 别名。
 */
function matchWorkspace(workspaces, raw) {
    const needle = raw.toLowerCase();
    const namesOf = (item) => [
        item.title.toLowerCase(),
        basename(item.path).toLowerCase(),
    ];
    const exact = workspaces.filter((item) => namesOf(item).includes(needle));
    const candidates = exact.length > 0
        ? exact
        : workspaces.filter((item) => namesOf(item).some((name) => name.startsWith(needle)));
    const [only] = candidates;
    if (candidates.length === 1 && only)
        return { workspace: only };
    if (candidates.length > 1) {
        return {
            error: {
                ok: false,
                reason: 'ambiguous',
                matches: candidates.map((item) => item.title),
            },
        };
    }
    return { error: { ok: false, reason: 'not-found', arg: raw } };
}
/** 从消息对象中提取纯文本（用于导出/统计） */
function extractMessageText(message) {
    const blocks = message?.content;
    if (!blocks || !Array.isArray(blocks))
        return '';
    const parts = [];
    for (const block of blocks) {
        if (block.type === 'text' && block.text) {
            parts.push(block.text);
        }
    }
    return parts.join('\n').trim();
}
//# sourceMappingURL=session-manager.js.map
