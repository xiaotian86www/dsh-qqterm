import { matchSessionTarget, mintSessionId, targetIdCandidate } from './session-id.ts';
import { samePath, SessionWorkspace } from './workspace.ts';
import { SessionWorktrees } from './session-worktrees.ts';
import { SessionPermissions } from './session-permissions.ts';
import { SessionModelSettings } from './session-model-settings.ts';
import { SessionListing } from './session-listing.ts';
import { readSessionTaskList, type SessionTaskList } from './session-tasks.ts';
import { translateSessionReferences } from './session-reference.ts';
import type { SessionPrefs } from './prefs.ts';
import {
  WORKTREE_NOT_REPO_REASON,
  WORKTREE_TIMEOUT_MS,
  WorktreeError,
  worktreeFailureText,
  type WorktreeReceiptFacts,
} from './worktree.ts';
import type {
  CommandsRegistryLike,
  CreatedWorktreeLike,
  HostPort,
  HostSelection,
  HostSessionInfo,
  SessionProjectionsLike,
} from '../host-port.ts';
import { mkdirSync } from 'node:fs';
import { sessionTitleOf } from '../session-source.ts';
import type { Logger } from '../../types.ts';
import type { QQTermConfig } from '../../config.ts';
import type { ModelRoute, ModelEntry } from '../model-port.ts';
import type {
  SessionEventLike,
  DshAgent,
  DshAgentHandle,
  DshAgentRegistry,
  AgentPresetsLike,
  PresetComposition,
  PresetEntry,
  PresetSwitchOutcome,
  ModelSwitchOutcome,
  EffortView,
  EffortSwitchOutcome,
  AgentOptionsLike,
  SettingsLike,
  PermissionPresetEntry,
  PermissionSwitchOutcome,
  ModelSettingsView,
  EffortSettingsView,
  PresetSettingsView,
  PermissionSettingsView,
  SettingWriteOptions,
  SessionRecord,
  SessionCreationFacts,
  SessionOpenResult,
  SessionPromptOutcome,
  BeginNewSessionOutcome,
  BackgroundSessionOutcome,
  SessionTargetResolution,
  SessionTargetOpenOutcome,
  SessionStatus,
  PendingUserAction,
  TokenUsageStats,
  SessionContextUsage,
  SessionTurnProgress,
  HostCommandRun,
  WorkspaceGroup,
  WorkspaceInfo,
  WorkspaceDetail,
  ChangeWorkspaceOutcome,
  SwitchSessionOutcome,
  RestoreOutcome,
  RenameSessionOutcome,
  ArchiveSessionOutcome,
  SendToOutcome,
  PromptPlacement,
  PromptSubmission,
  SteerQueuedOutcome,
  RemoveQueuedOutcome,
  RetryPromptOutcome,
  WorktreeInfo,
  StopActivityOutcome,
  StopAllActivityOutcome,
} from './types.ts';
import type { PullSnapshot } from './pull.ts';
import { errorMessage } from '../../errors.ts';

const BUSY_ENTER_SETTINGS_NS = 'ui-conversation';
const BUSY_ENTER_FIELD = 'busyEnter';

/** 与宿主 latestCompletedPrefixBoundary 同口径，边界规则不能各自演化 */
export function latestCompletedPrefixBoundary(events: readonly unknown[]): number | undefined {
  const list = events as Array<{ type?: string; seq?: number; surfaceOp?: string }>;
  let lastTurnEndSeq: number | undefined;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const candidate = list[i];
    if (candidate?.type === 'turn/end') {
      lastTurnEndSeq = candidate.seq;
      break;
    }
  }
  if (lastTurnEndSeq === undefined) return undefined;
  let boundary = lastTurnEndSeq;
  for (const next of list.slice(boundary + 1)) {
    if (next.type === 'turn/start'
      || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break;
    if (next.seq !== undefined) boundary = next.seq;
  }
  return boundary;
}

interface SpawnedWorktree {
  tree: CreatedWorktreeLike;
  parent?: string;
}

/**
 * 内存里的新会话待定值，重启即丢。当前值型接到会话才清；开关型建会话时消费复位。
 * `/new` 不清，否则用户刚设的值会被同一条命令自己抹掉。
 */
interface PendingSession {
  model?: ModelRoute;
  /** 对象存在表示显式设置过；value 为 undefined 表示恢复模型默认 */
  effort?: { value?: string };
  preset?: string;
  permission?: string;
  worktree: boolean;
  team: boolean;
}

export interface SessionInteractions {
  hasPendingQuestion(sessionId: string): boolean;
  pendingUserAction(sessionId: string): PendingUserAction | undefined;
  answerQuestion(sessionId: string, text: string): boolean;
  replayApproval(sessionId: string): Promise<boolean>;
  replayQuestion(sessionId: string): Promise<boolean>;
  cancelPending(sessionId: string): void;
  handoffPending(sessionId: string): void;
  handoffAllPending(): void;
}

/** 只扫内存中 live 的 agent：运行中的子会话必然活着，免为一次 /status 列全部持久化会话 */
function runningDescendantCount(rootId: string, agents: DshAgentRegistry): number {
  let count = 0;
  for (const agent of agents.list()) {
    if (agent.status !== 'running') continue;
    const visited = new Set<string>([agent.id]);
    let header = agent.session.header;
    while (header?.origin === 'subagent' && header.parentSession !== undefined) {
      const parentId = header.parentSession;
      if (parentId === rootId) {
        count += 1;
        break;
      }
      if (visited.has(parentId)) break;
      visited.add(parentId);
      header = agents.get(parentId)?.session.header;
    }
  }
  return count;
}

export class SessionManager {
  private readonly currentByKey = new Map<string, string>();
  /** 仅旧路径（宿主没有 sessionController）下由 QQ dispose 的 agent id，不存 agent 或会话记录。 */
  private readonly legacyOwned = new Set<string>();
  private readonly legacyAgents = new Map<string, DshAgent>();
  private readonly releasedAgents = new WeakSet<DshAgent>();
  private readonly recordViews = new WeakMap<DshAgent, SessionRecord>();
  private disposingLegacy = false;
  /**
   * 同 key 正在进行的 getOrCreate（singleflight）。
   *
   * 命令与待答回答不进入普通提示词的合并队列，可能与普通消息并发进入；
   * 同 key 并发进入会各自 resume/create，产出两个 agent，
   * 后写入 records 的覆盖前者且前者无人 dispose（泄漏）。
   */
  private inflight = new Map<string, Promise<SessionOpenResult>>();
  private readonly selectionChains = new Map<string, Promise<void>>();
  private readonly workspace: SessionWorkspace;
  private readonly worktrees: SessionWorktrees;
  private readonly permissions: SessionPermissions;
  private readonly modelSettings: SessionModelSettings;
  private readonly listing: SessionListing;
  private pendingSession: PendingSession = { worktree: false, team: false };
  private readonly prefs: SessionPrefs;
  private readonly host: HostPort;
  private readonly agents: DshAgentRegistry;
  private readonly config: QQTermConfig;
  private readonly logger: Logger;
  private readonly interactions?: SessionInteractions;
  /** `/to s:id --` 空文本进入的回答模式 */
  private answerTarget?: string;



  constructor(
    host: HostPort,
    agents: DshAgentRegistry,
    config: QQTermConfig,
    logger: Logger,
    prefs: SessionPrefs,
    fallbackWorkspacePath: string,
    interactions?: SessionInteractions,
  ) {
    this.interactions = interactions;
    this.agents = agents;
    this.config = config;
    this.logger = logger;
    this.host = host;
    this.prefs = prefs;
    this.workspace = new SessionWorkspace(
      this.host,
      this.prefs,
      () => this.sessionKey(),
      fallbackWorkspacePath,
      this.logger,
    );
    this.worktrees = new SessionWorktrees(this.host, () => this.sessionProjections, this.logger);
    this.permissions = new SessionPermissions(this.host, this.logger, this.pendingSession, {
      sessionKey: () => this.sessionKey(),
      currentRecord: (key) => this.currentRecord(key),
      findRecord: (sessionId) => this.findBySessionId(sessionId),
      settings: () => this.getSettingsService(),
    });
    this.modelSettings = new SessionModelSettings(
      this.host,
      this.logger,
      () => this.pendingSession,
      () => this.sessionProjections,
      {
        sessionKey: () => this.sessionKey(),
        getSessionRecord: (id) => this.getSessionRecord(id),
        currentRecord: (key) => this.currentRecord(key),
        serializeSelection: (id, operation) => this.serializeSelection(id, operation),
        defaultPresetId: () => this.defaultPresetId(),
        resolvePersistedPreset: (id) => this.resolvePersistedPreset(id),
      },
    );
    this.listing = new SessionListing(this.host, this.agents, this.prefs, this.worktrees, this.logger, {
      sessionKey: () => this.sessionKey(),
      currentSessionId: (key) => this.currentSessionId(key),
      recordOf: (id) => this.findBySessionId(id),
      pendingUserAction: (id) => this.interactions?.pendingUserAction(id),
    });
    this.logger.info(`host adapter capabilities: ${this.host.capabilities.join(', ')}`);
    this.registerAgentDisposed();
    this.registerSessionArchived();
  }

  /**
   * agent 被外部关闭时摘掉记录，避免继续向死 agent 转发事件或发 prompt。
   * 事件按 agent 作用域派发，根作用域监听器必须带 `global` 才能收到。
   */
  private registerAgentDisposed(): void {
    this.host.onAgentDisposed((payload) => {
      const agent = (payload as { agent?: DshAgent } | null)?.agent;
      if (!agent) return;
      this.selectionChains.delete(agent.id);
      this.cancelPendingFor(agent.id);
      this.logger.info(`session agent disposed: sessionId=${agent.id}`);
    });
  }

  /**
   * 归档事件在 workspace 注册表的写队列里派发，宿主会 await 监听器：这里只同步摘指针，
   * dispose 交给后台跑完，不占着队列等 I/O。
   */
  private registerSessionArchived(): void {
    this.host.onSessionArchived((sessionId) => {
      void this.handleSessionArchived(sessionId).catch((err: unknown) => {
        this.logger.warn(`session archive follow-up failed: id=${sessionId} ${errorMessage(err)}`);
      });
    });
  }

  /**
   * agentPresets 是可选服务，由适配层软读：不能直接读宿主上下文属性——未 inject 的属性访问
   * 会直接抛错，可选链兜不住。取不到时相关命令按未知处理，会话走宿主默认组合。
   */
  private getPresetsService(): AgentPresetsLike | undefined {
    return this.host.agentPresets();
  }

  private getSettingsService(): SettingsLike {
    return this.host.settings();
  }

  private defaultPresetId(): string | undefined {
    try {
      return this.getPresetsService()?.defaultId;
    } catch (err) {
      this.logger.debug(`default preset unavailable: ${errorMessage(err)}`);
      return undefined;
    }
  }

  private async resolvePersistedPreset(sessionId: string): Promise<string | undefined> {
    return (await this.host.sessionHeader(sessionId))?.agentPreset;
  }

  getEffectiveModel(sessionId?: string): ModelRoute { return this.modelSettings.getEffectiveModel(sessionId); }

  getEffectivePreset(sessionId?: string): string | undefined { return this.modelSettings.getEffectivePreset(sessionId); }

  getModelSettings(): ModelSettingsView { return this.modelSettings.getModelSettings(); }

  getPresetSettings(): PresetSettingsView { return this.modelSettings.getPresetSettings(); }

  getPermissionSettings(): PermissionSettingsView {
    return this.permissions.getView();
  }

  getWorktreeSettings(): { hasSession: boolean; current: boolean } {
    const record = this.getSessionRecord();
    return {
      hasSession: record !== undefined,
      current: record === undefined
        ? this.pendingSession.worktree
        : this.worktreeOf() !== undefined,
    };
  }

  getTeamSettings(): { hasSession: boolean; current: boolean } {
    const record = this.getSessionRecord();
    return {
      hasSession: record !== undefined,
      current: record === undefined
        ? this.pendingSession.team
        : this.teamEnabled() === true,
    };
  }

  presetsAvailable(): boolean { return this.modelSettings.presetsAvailable(); }

  worktreesAvailable(): boolean {
    return this.host.worktrees() !== undefined;
  }

  /**
   * 建树预检要提前到命令上拒绝，否则 `-w` 意图会留下，下一条消息才撞同一堵墙。
   */
  private worktreeAvailableAt(directory: string): boolean {
    return this.worktrees.availableAt(directory);
  }

  teamsAvailable(): boolean {
    return this.worktrees.teamsAvailable();
  }

  /** 基线到创建那一刻才读 chatDir 的 HEAD，设完开关后再切目录、切分支按最终目录算 */
  pendingWorktreeEnabled(): boolean {
    return this.pendingSession.worktree;
  }

  /** 工作树只能随下一条消息的新会话建立；有当前会话时回绝，不改待定值 */
  setWorktreeMode(enabled: boolean): string | undefined {
    if (this.getSessionRecord() !== undefined) return '不支持修改当前会话的工作树';
    this.pendingSession.worktree = enabled;
    return undefined;
  }

  pendingTeamEnabled(): boolean {
    return this.pendingSession.team;
  }

  /** 有会话时改当前会话，否则留给下一条消息建的会话；失败只回原因，不改待定值 */
  async setTeamMode(enabled: boolean): Promise<string | undefined> {
    const record = this.getSessionRecord();
    if (record === undefined) {
      this.pendingSession.team = enabled;
      return undefined;
    }
    return this.serializeSelection(record.sessionId, () =>
      this.worktrees.setTeamEnabled(record.agent, enabled, record.sessionId),
    );
  }

  /**
   * 待定当前值必须赶在首条消息前落到刚建好的会话上；单项失败只记警示，不影响其余设置、
   * 也不丢会话。前台建会话后 `setCurrent` 清掉待定值；后台不接指针，值留给下一条消息。
   */
  private async applyPendingSettings(agent: DshAgent, key: string): Promise<string | undefined> {
    const warnings: string[] = [];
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
        : this.host.resolveDefault());
      let effort = pendingEffort?.value;
      const hasModel = pendingModel === undefined || await this.host.hasModel(base.provider, base.model).catch(() => false);

      if (!hasModel) {
        warnings.push(`模型 ${base.provider}/${base.model} 不可用`);
      } else if (effort !== undefined) {
        const reasoning = await this.host.reasoningInfo(base).catch(() => undefined);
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
        } catch (err) {
          warnings.push(`模型 ${base.provider}/${base.model} 没写成: ${errorMessage(err)}`);
        }
      }
    }

    const permission = this.pendingSession.permission;
    if (permission !== undefined) {
      if (!this.permissions.names().includes(permission)) {
        warnings.push(`权限预设 ${permission} 不可用`);
      } else {
        try {
          this.permissions.setForSession(agent.id, permission);
          this.logger.info(`pending permission applied: key=${key} preset=${permission}`);
        } catch (err) {
          warnings.push(`权限预设 ${permission} 没写成: ${errorMessage(err)}`);
        }
      }
    }

    return warnings.length > 0 ? warnings.join('；') : undefined;
  }

  /**
   * 必须赶在首条消息之前：宿主工具的 when 在步骤准备时求值，晚一步第一轮就看不到
   * 团队工具。失败不回滚会话，原因带回回执。
   */
  private async enableTeam(agent: DshAgent, key: string): Promise<string | undefined> {
    return this.worktrees.setTeamEnabled(agent, true, key);
  }

  async listPresets(): Promise<PresetEntry[]> { return this.modelSettings.listPresets(); }

  async setModelOverride(route: ModelRoute, options: SettingWriteOptions = {}): Promise<ModelSwitchOutcome> { return this.modelSettings.setModelOverride(route, options); }

  async getEffortView(sessionId?: string): Promise<EffortView> { return this.modelSettings.getEffortView(sessionId); }

  async getEffortSettings(): Promise<EffortSettingsView> { return this.modelSettings.getEffortSettings(); }

  async selectEffort(effort: string | undefined, options: SettingWriteOptions = {}): Promise<EffortSwitchOutcome> { return this.modelSettings.selectEffort(effort, options); }

    private hostSelection(agent?: DshAgent): HostSelection | undefined { return this.modelSettings.hostSelection(agent); }

  private agentOptionsFor(): AgentOptionsLike { return this.modelSettings.agentOptionsFor(); }

    async setPresetOverride(presetId: string, options: SettingWriteOptions = {}): Promise<PresetSwitchOutcome> { return this.modelSettings.setPresetOverride(presetId, options); }

  listPermissionPresets(): PermissionPresetEntry[] {
    return this.permissions.list();
  }

  getPermissionPreset(sessionId?: string): string | undefined {
    return this.permissions.getPreset(sessionId);
  }

  private repairUnreadableDefaultPermission(): void {
    this.permissions.repairUnreadableDefault();
  }

  async setPermissionPreset(
    preset: string,
    options: SettingWriteOptions = {},
  ): Promise<PermissionSwitchOutcome> {
    return this.permissions.set(preset, options);
  }

  async listAvailableModels(): Promise<ModelEntry[]> {
    return this.host.listModels();
  }

  listProviders(): string[] {
    return this.host.listProviders();
  }

  getSessionRecord(sessionId?: string): SessionRecord | undefined {
    return sessionId === undefined ? this.currentRecord() : this.findBySessionId(sessionId);
  }

  /**
   * 当前聊天接的会话 id（内存指针优先，其次 prefs 里落盘的映射）。
   *
   * 两处都为空 = 这个聊天还没有会话（首次使用或刚 `/new`），不是错误状态。
   */
  currentSessionId(key: string = this.sessionKey()): string | undefined {
    return this.currentByKey.get(key) ?? this.prefs.getSessionId(key);
  }

  isCurrentSession(sessionId: string): boolean {
    return this.currentSessionId() === sessionId;
  }

  isRunningSession(sessionId: string): boolean {
    return this.findBySessionId(sessionId)?.agent.status === 'running';
  }

  /** 卡片等待是交互层状态，不是 agent.status；没有交互层就没有等待 */
  pendingUserAction(sessionId?: string): PendingUserAction | undefined {
    const record = this.getSessionRecord(sessionId);
    return record === undefined ? undefined : this.interactions?.pendingUserAction(record.sessionId);
  }

  async sessionTitle(sessionId: string): Promise<string | undefined> {
    const record = this.findBySessionId(sessionId);
    if (record !== undefined) {
      const title = await sessionTitleOf(record);
      if (title !== undefined) return title;
    }
    return (await this.host.sessionTitles([sessionId])).get(sessionId);
  }

  isSessionFeatureEnabled(): boolean {
    return this.prefs.getSessionFeatureEnabled();
  }

  /** 会话功能是 QQ 这一侧的总开关；打开时所有带会话 id 的消息与交互都接收，不因此获取会话。 */
  acceptsSession(_sessionId: string): boolean {
    return this.isSessionFeatureEnabled();
  }

  setSessionFeatureEnabled(enabled: boolean): void {
    const changed = this.isSessionFeatureEnabled() !== enabled;
    this.prefs.setSessionFeatureEnabled(enabled);
    if (!enabled && changed) {
      this.interactions?.handoffAllPending();
      void this.disposeAll();
    }
  }

  presentToolResult(sessionId: string, name: string, rawArgs: string, data: unknown): unknown {
    const record = this.findBySessionId(sessionId);
    if (record === undefined) return undefined;
    return this.host.presentToolResult(record.sessionId, name, rawArgs, data);
  }

  hasCurrentSession(): boolean {
    const sessionId = this.currentSessionId();
    if (sessionId === undefined) return false;
    return this.currentRecord() !== undefined || this.agents.get(sessionId) !== undefined;
  }

  renameSession(sessionId: string, title: string): RenameSessionOutcome {
    const record = this.findAttachedRecord(sessionId);
    if (record) return this.renameRecord(record, title);

    const live = this.agents.get(sessionId);
    if (live === undefined) return { ok: false, reason: 'no-session' };
    return this.renameLive(sessionId, title);
  }

  async renameSessionWithOpen(
    sessionId: string,
    title: string,
  ): Promise<RenameSessionOutcome> {
    const first = this.renameSession(sessionId, title);
    if (first.ok || first.reason !== 'no-session') return first;

    // 空标题不值得先接回来：接回是可见的副作用，改不成就不该发生
    if (title.trim() === '') return { ok: false, reason: 'invalid', message: '新标题不能为空' };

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

  private renameRecord(record: SessionRecord, title: string): RenameSessionOutcome {
    return this.renameLive(record.sessionId, title);
  }

  private renameLive(
    sessionId: string,
    title: string,
  ): RenameSessionOutcome {
    const trimmed = title.trim();
    if (trimmed === '') return { ok: false, reason: 'invalid', message: '新标题不能为空' };

    const outcome = this.host.renameSession(sessionId, trimmed);
    if (outcome.ok) {
      this.logger.info(`session renamed: sessionId=${sessionId} title=${outcome.title}`);
    } else {
      this.logger.warn(`session rename failed: sessionId=${sessionId} reason=${outcome.reason}${outcome.message ? ` err=${outcome.message}` : ''}`);
    }
    return outcome;
  }

  listAcquiredSessions(): readonly SessionRecord[] {
    if (this.host.hostSessionControl === true) {
      return this.agents.list().filter((agent) => !this.releasedAgents.has(agent)).map((agent) => this.recordFor(agent));
    }
    const out: SessionRecord[] = [];
    for (const id of this.legacyOwned) {
      const record = this.findBySessionId(id);
      if (record !== undefined) out.push(record);
    }
    return out;
  }

  /**
   * 先 cancel 生成再 kill 任务：反过来任务结束可能先把已中止的轮次推进一步。
   * 只处理已获取会话，不为了停止偷偷拉起冷会话。
   */
  stopSessionActivity(sessionId: string): StopActivityOutcome {
    const record = this.findBySessionId(sessionId);
    if (record === undefined) return { cancelled: false, jobs: 0 };
    const cancelled = record.agent.status === 'running';
    if (cancelled) record.agent.cancel({ kind: 'user' });
    return { cancelled, jobs: this.host.killLiveJobs(sessionId) };
  }

  stopAllActivity(): StopAllActivityOutcome {
    const cancelled: string[] = [];
    let jobs = 0;
    for (const record of this.listAcquiredSessions()) {
      if (record.agent.status === 'running') {
        record.agent.cancel({ kind: 'user' });
        this.cancelPendingFor(record.sessionId);
        cancelled.push(record.sessionId);
      }
      jobs += this.host.killLiveJobs(record.sessionId);
    }
    return { cancelled, jobs };
  }

  private currentRecord(key: string = this.sessionKey()): SessionRecord | undefined {
    const sessionId = this.currentSessionId(key);
    return sessionId === undefined ? undefined : this.findBySessionId(sessionId);
  }

  async getStatus(sessionId?: string): Promise<SessionStatus> {
    const record = this.getSessionRecord(sessionId);
    const route = this.getEffectiveModel(sessionId);

    return {
      active: !!record,
      sessionId: record?.sessionId,
      provider: route?.provider,
      model: route?.model,
      preset: record?.agentPreset,
      messageCount: await this.countMessages(record),
    };
  }

  /** 任务是否结束只有宿主 jobs 注册表知道；服务缺失时状态行按 0，不解释 */
  liveJobCount(sessionId?: string): number {
    const record = this.getSessionRecord(sessionId);
    return record === undefined ? 0 : this.host.liveJobCount(record.sessionId);
  }

  /** 子会话没有 QQ 侧记录，是否生成只看宿主 agent 注册表，隔代子会话也算 */
  async runningChildCount(sessionId?: string): Promise<number> {
    const record = this.getSessionRecord(sessionId);
    if (record === undefined) return 0;
    return runningDescendantCount(record.sessionId, this.agents);
  }

  async getTokenUsage(sessionId?: string): Promise<TokenUsageStats> {
    const record = this.getSessionRecord(sessionId);
    const stats: TokenUsageStats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    if (!record) return stats;

    const events = await this.host.sessionEvents(record.sessionId) as readonly SessionEventLike[];
    if (!events) return stats;

    for (const event of events) {
      if (event.type !== 'assistant/message') continue;

      const usage = event.data?.usage;
      if (!usage) continue;
      stats.input += usage.inputTokens ?? 0;
      stats.output += usage.outputTokens ?? 0;
      stats.cacheRead += usage.cacheReadTokens ?? 0;
      stats.cacheWrite += usage.cacheWriteTokens ?? 0;
    }

    return stats;
  }

  async getContextUsage(sessionId?: string): Promise<SessionContextUsage> {
    const record = this.getSessionRecord(sessionId);
    const usage: SessionContextUsage = {};
    if (!record) return usage;

    const events = await this.host.sessionEvents(record.sessionId) as readonly SessionEventLike[];
    if (!events || events.length === 0) return usage;

    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (!event) continue;

      if (event.type === 'assistant/message' && usage.used === undefined) {
        const total = event.data?.usage?.totalTokens;
        if (typeof total === 'number') usage.used = total;
      }

      if (event.type === 'request/context' && usage.window === undefined) {
        const data = event.data as
          | { contextWindow?: unknown; provider?: unknown; model?: unknown }
          | undefined;
        if (typeof data?.contextWindow === 'number') usage.window = data.contextWindow;
        if (typeof data?.provider === 'string') usage.provider = data.provider;
        if (typeof data?.model === 'string') usage.model = data.model;
      }

      if (usage.used !== undefined && usage.window !== undefined) break;
    }

    return usage;
  }

  /**
   * 只读事件流现算，不加生命周期：找不到未结束的 turn 时返回 undefined（刚结束，
   * 或日志被压缩过）。
   */
  async getTurnProgress(sessionId?: string): Promise<SessionTurnProgress | undefined> {
    const record = this.getSessionRecord(sessionId);
    if (!record) return undefined;

    const events = await this.host.sessionEvents(record.sessionId) as readonly SessionEventLike[];
    if (!events || events.length === 0) return undefined;

    let startIndex = -1;
    for (let i = events.length - 1; i >= 0; i--) {
      const type = events[i]?.type;
      if (type === 'turn/end') return undefined;
      if (type === 'turn/start') {
        startIndex = i;
        break;
      }
    }
    if (startIndex === -1) return undefined;

    const startedAt = events[startIndex]?.time;
    if (typeof startedAt !== 'number') return undefined;

    let step: number | undefined;
    let waitingSince = startedAt;
    let retry: SessionTurnProgress['retry'];
    const pending = new Map<string, { name: string; since: number }>();

    for (let i = startIndex + 1; i < events.length; i++) {
      const event = events[i];
      if (!event) continue;
      const data = event.data as Record<string, unknown> | undefined;
      const time = typeof event.time === 'number' ? event.time : waitingSince;

      switch (event.type) {
        case 'step/start': {
          const value = data?.step;
          if (typeof value === 'number') step = value;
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
          const message = data?.message as { callId?: unknown } | undefined;
          const callId = typeof message?.callId === 'string' ? message.callId : undefined;
          if (callId !== undefined) {
            pending.delete(callId);
          } else {
            const oldest = pending.keys().next();
            if (!oldest.done) pending.delete(oldest.value);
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
      let oldest: { name: string; since: number } | undefined;
      for (const item of pending.values()) {
        if (!oldest || item.since < oldest.since) oldest = item;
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

  async exportMarkdown(): Promise<string> {
    const record = this.getSessionRecord();
    if (!record) return '';

    const events = await this.host.sessionEvents(record.sessionId) as readonly SessionEventLike[];
    if (!events || events.length === 0) return '';

    const lines: string[] = [`# QQ 会话导出\n`, `> session: ${record.sessionId}\n`];

    for (const event of events) {
      if (event.type === 'user/message') {
        const text = extractMessageText(event.message);
        if (text) lines.push(`## 用户\n\n${text}\n`);
      } else if (event.type === 'assistant/message') {
        const text = extractMessageText(event.message);
        if (text) lines.push(`## 助手\n\n${text}\n`);
      }
    }

    return lines.join('\n');
  }

  private async countMessages(record: SessionRecord | undefined): Promise<number> {
    if (!record) return 0;
    const events = await this.host.sessionEvents(record.sessionId) as readonly SessionEventLike[];
    if (!events) return 0;

    let count = 0;
    for (const event of events) {
      if (event.type === 'user/message' || event.type === 'assistant/message') {
        count += 1;
      }
    }
    return count;
  }

  private sessionKey(): string {
    return `qqterm:${this.config.appId}:chat`;
  }

  /**
   * 选择写入是读-改-写，并发进入会用旧值覆盖对方；只串 QQ 渠道自己的写入，
   * Web 端同时改同一个会话不在这条链上。
   */
  private serializeSelection<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.selectionChains.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation);
    this.selectionChains.set(sessionId, result.then(() => undefined, () => undefined));
    return result;
  }

  private get commands(): CommandsRegistryLike {
    return this.host.commands();
  }

  private get sessionProjections(): SessionProjectionsLike {
    return this.host.sessionProjections();
  }

  private persistSessionId(sessionKey: string, sessionId: string): void {
    if (this.prefs.getSessionId(sessionKey) !== sessionId) {
      this.prefs.setSessionId(sessionKey, sessionId);
    }
  }

  private async composePreset(presetId?: string): Promise<PresetComposition> {
    const presets = this.getPresetsService();
    if (!presets) return {};

    try {
      const resolved = await presets.resolve(presetId);
      const resolvedId = resolved.id;
      return {
        agentPreset: resolvedId,
        setup: async (agentCtx: unknown) => {
          await presets.mount(agentCtx, resolvedId);
        },
      };
    } catch (err) {
      this.logger.warn(
        `qqterm: preset ${presetId ?? '(default)'} unavailable: ${errorMessage(err)} — using host composition`,
      );
      return {};
    }
  }

  async getOrCreate(): Promise<SessionRecord> {
    return (await this.getOrCreateResult()).record;
  }

  async getOrCreateResult(): Promise<SessionOpenResult> {
    const key = this.sessionKey();
    const existing = this.currentRecord(key);

    if (existing) {
      this.touch(existing);
      return { record: existing };
    }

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
    } finally {
      this.inflight.delete(key);
    }
  }

  private touch(_record: SessionRecord): void {}

  /** 接到会话即消费全部待定值（含开关），只对这条会话生效 */
  private setCurrent(key: string, sessionId: string): void {
    this.currentByKey.set(key, sessionId);
    this.persistSessionId(key, sessionId);
    this.pendingSession = { worktree: false, team: false };
  }

  /**
   * 外部归档只改变「这个会话还能不能当当前会话」，不取消用户归档前定下的建会话意图。
   */
  private clearPointer(key: string): void {
    this.currentByKey.delete(key);
    if (this.prefs.getSessionId(key) !== undefined) this.prefs.clearSessionId(key);
  }

  private clearCurrent(key: string): void {
    this.clearPointer(key);
    // 待定开关与当前值都留给下一条消息：/new 只是清指针，没说要取消刚开的开关；
    // 建会话或切换会话时才消费（见 setCurrent）
  }

  private async openSession(
    key: string,
  ): Promise<SessionOpenResult> {
    const mapped = this.prefs.getSessionId(key);
    const sessionId = mapped ?? mintSessionId();
    this.logger.info(`getOrCreate: key=${key} sessionId=${sessionId}`);

    let directory = this.chatDirectory();

    const known = this.findBySessionId(sessionId);
    if (known) {
      this.touch(known);
      this.setCurrent(key, sessionId);
      this.setChatDir(this.headerCwd(known.agent) ?? directory);
      return { record: known };
    }

    let agent: DshAgent;
    let handle: DshAgentHandle | undefined;
    let agentPreset: string | undefined;
    let worktree: SpawnedWorktree | undefined;
    let teamError: string | undefined;
    let settingWarning: string | undefined;

    const live = this.agents.get(sessionId);
    if (live) {
      agent = live;
      agentPreset = await this.resolvePersistedPreset(sessionId);
      directory = this.host.sessionDirectory(sessionId) ?? directory;
      this.logger.info(`reusing live agent: key=${key}`);
    } else {
      // resume/create 共用同一组合：解析一次，避免重复 resolve/mount 目录
      const persistedPreset = await this.resolvePersistedPreset(sessionId);
      const presetId = mapped === undefined
        ? (this.pendingSession.preset ?? persistedPreset)
        : persistedPreset;
      const useHost = this.host.hostSessionControl === true && this.host.resolveSessionAgent !== undefined;
      const composed = useHost ? undefined : await this.composePreset(presetId);
      agentPreset = composed ? composed.agentPreset : presetId;
      try {
        if (useHost) {
          const resolved = await this.host.resolveSessionAgent!(sessionId);
          if (resolved.ok) {
            agent = resolved.agent as DshAgent;
            directory = this.host.sessionDirectory(sessionId) ?? directory;
            const resumedRoute = this.hostSelection(agent) ?? this.host.resolveDefault();
            this.logger.info(`host resumed session: key=${key} preset=${agentPreset ?? 'none'} route=${resumedRoute.provider}/${resumedRoute.model}`);
          } else {
            const failure = Object.assign(new Error(resolved.message ?? resolved.reason), { code: resolved.reason });
            if (!(await this.mayCreateAfterResumeFailure(key, sessionId, failure))) throw failure;
            mkdirSync(directory, { recursive: true });
            const created = await this.spawnSession(key, sessionId, directory, agentPreset, undefined, this.pendingSession.worktree);
            agent = created.agent;
            handle = created.handle;
            directory = created.directory;
            worktree = created.worktree;
            if (this.pendingSession.team) teamError = await this.enableTeam(agent, key);
            settingWarning = await this.applyPendingSettings(agent, key);
            this.logger.info(`host created session: key=${key} sessionId=${sessionId} preset=${agentPreset ?? 'none'} cwd=${directory}`);
          }
        } else {
          // 与核心一致：agentOptions 是响应式 getter，会话里记录过的选择优先
          const resumeOptions = this.agentOptionsFor();
          const resumed = await this.agents.resume({
            resumeSessionId: sessionId,
            agentOptions: resumeOptions,
            ...(composed?.setup ? { setup: composed.setup } : {}),
          });
          agent = resumed.agent;
          handle = resumed;
          directory = this.host.sessionDirectory(sessionId) ?? directory;
          try {
            directory = await this.restoreWorktree(agent, directory);
          } catch (err) {
            await handle.dispose().catch(() => {});
            throw err;
          }
          const resumedRoute = this.hostSelection(agent) ?? this.host.resolveDefault();
          this.logger.info(`resumed session: key=${key} preset=${agentPreset ?? 'none'} route=${resumedRoute.provider}/${resumedRoute.model}`);
        }
      } catch (err) {
        if (useHost) throw err;
        if (err instanceof WorktreeError) throw err;
        if (!(await this.mayCreateAfterResumeFailure(key, sessionId, err))) throw err;
        mkdirSync(directory, { recursive: true });
        const created = await this.spawnSession(key, sessionId, directory, agentPreset, composed?.setup, this.pendingSession.worktree);
        agent = created.agent;
        handle = created.handle;
        directory = created.directory;
        worktree = created.worktree;
        if (this.pendingSession.team) teamError = await this.enableTeam(agent, key);
        settingWarning = await this.applyPendingSettings(agent, key);
        this.logger.info(`created new session: key=${key} sessionId=${sessionId} preset=${agentPreset ?? 'none'} cwd=${directory}`);
      }
    }

    const record: SessionRecord = {
      sessionKey: key,
      sessionId,
      agent,
      ...(handle ? { handle } : {}),
      ...(agentPreset ? { agentPreset } : {}),
    };
    this.adoptRecord(record);

    const facts: SessionCreationFacts = {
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

    this.setCurrent(key, sessionId);

    // 落点取工作区 header.cwd，不是树里的运行目录
    const workspace = this.headerCwd(agent) ?? directory;
    if (workspace) this.setChatDir(workspace);

    // 宿主只在客户端 session.create RPC 时挂载会话，插件建的会话要幂等补挂，不阻塞消息。
    // 必须传 header.cwd：工作区按主目录解析，传树路径会凭空多出一个以树名命名的工作区。
    const attachCwd = this.headerCwd(agent) ?? directory;
    if (attachCwd) void this.host.attachSessionToWorkspace(sessionId, attachCwd);

    return { ...facts, record };
  }

  private worktreeBase(directory: string, wanted: boolean): string | undefined {
    return this.worktrees.base(directory, wanted);
  }

  /**
   * `wanted` 由调用方传入，这里不读也不清待定开关：建树失败时宿主不回滚分支与检出，
   * 这里只关掉刚新建的 agent，意图保留，用户重发即重新尝试。
   */
  private async spawnSession(
    key: string,
    sessionId: string,
    directory: string,
    agentPreset: string | undefined,
    setup: PresetComposition['setup'],
    wanted: boolean,
  ): Promise<{
    agent: DshAgent;
    handle?: DshAgentHandle;
    directory: string;
    worktree?: SpawnedWorktree;
  }> {
    const base = this.worktreeBase(directory, wanted);
    if (wanted && base === undefined && this.host.worktrees() !== undefined) {
      throw new WorktreeError('create', WORKTREE_NOT_REPO_REASON);
    }
    // 基点按 chatDir 的 HEAD 算：宿主默认取 repository root 的 HEAD，在树里再开会话
    // 会从主检出而不是当前分支拉出。读不到 HEAD 就不建会话——不降级到主检出。
    const plan = base === undefined
      ? undefined
      : { base, head: await this.headForWorktree(directory) };
    this.repairUnreadableDefaultPermission();
    const hostCreate = this.host.createHostSession;
    let created: { agent: DshAgent; dispose?: () => Promise<void> };
    if (this.host.hostSessionControl === true && typeof hostCreate === 'function' && this.host.resolveSessionAgent !== undefined) {
      const result = await hostCreate.call(this.host, {
        sessionId,
        cwd: plan?.base ?? directory,
        ...(agentPreset ? { agentPreset } : {}),
      });
      if (!result.ok) throw new Error(result.message ?? '宿主创建会话失败');
      const resolved = await this.host.resolveSessionAgent.call(this.host, result.sessionId);
      if (!resolved.ok) throw new Error(resolved.message ?? '宿主获取会话失败');
      created = { agent: resolved.agent as DshAgent };
    } else {
      const legacy = await this.agents.create({
        sessionId,
        // 树的池与 .git/worktrees 登记都落在基点下，所以 header.cwd 必须是基点
        meta: {
          cwd: plan?.base ?? directory,
          ...(agentPreset ? { agentPreset } : {}),
        },
        agentOptions: this.agentOptionsFor(),
        ...(setup ? { setup } : {}),
      });
      created = { agent: legacy.agent, dispose: () => legacy.dispose() };
    }

    const worktrees = this.host.worktrees();
    if (plan === undefined || worktrees === undefined) {
      return { agent: created.agent, ...(created.dispose ? { handle: created as unknown as DshAgentHandle } : {}), directory };
    }

    try {
      const tree = await worktrees.create(
        created.agent.id,
        { from: plan.head.commit },
        AbortSignal.timeout(WORKTREE_TIMEOUT_MS),
      );
      this.logger.info(`created worktree: key=${key} branch=${tree.branch} path=${tree.path}`);
      return {
        agent: created.agent,
        ...(created.dispose ? { handle: created as unknown as DshAgentHandle } : {}),
        directory: tree.path,
        worktree: {
          tree,
          ...(plan.head.branch === undefined ? {} : { parent: plan.head.branch }),
        },
      };
    } catch (err) {
      this.logger.warn(`worktree creation failed: key=${key} ${errorMessage(err)}`);
      created.agent.cancel({ kind: 'user' });
      if (created.dispose) await created.dispose().catch(() => {});
      else if (this.host.cancelSession) await this.host.cancelSession(sessionId);
      throw new WorktreeError('create', worktreeFailureText(err), err, plan.head.branch);
    }
  }

  private async headForWorktree(directory: string): Promise<{ commit: string; branch?: string }> {
    return this.worktrees.headFor(directory);
  }

  /** 宿主 restore 只重建检出、不切调用方目录，所以成功后才由插件把目录改回树路径 */
  private async restoreWorktree(agent: DshAgent, directory: string): Promise<string> {
    return this.worktrees.restore(agent, directory);
  }

  private headerCwd(agent: DshAgent): string | undefined {
    return this.worktrees.headerCwd(agent);
  }

  worktreeOf(sessionId?: string): WorktreeInfo | undefined {
    const record = this.getSessionRecord(sessionId);
    if (record === undefined) return undefined;
    return this.worktrees.of(record);
  }

  /** 读会话日志里的团队投影而非 agentTeams 服务，没装团队包时读不到投影 */
  teamEnabled(sessionId?: string): boolean | undefined {
    const record = this.getSessionRecord(sessionId);
    if (record === undefined) return undefined;
    return this.worktrees.teamEnabled(record);
  }

  /** 只读当前生效的会话投影：任务列表不落插件自己的缓存，宿主换轮后这里立即跟着变。 */
  taskListOf(sessionId?: string): SessionTaskList | undefined {
    const record = this.getSessionRecord(sessionId);
    if (record === undefined) return undefined;
    return readSessionTaskList(this.sessionProjections, record.sessionId, (key, err) => {
      this.logger.debug(`task projection unavailable: key=${key} ${errorMessage(err)}`);
    });
  }

  hasWorktree(sessionId: string): boolean {
    const record = this.findBySessionId(sessionId);
    return record !== undefined && this.worktrees.has(record);
  }

  /**
   * 只有「会话确实不在盘上」才可创建：损坏/占用/后端故障沿用同一 id 重建，会把同一 sessionId
   * 写进多个 project 目录，宿主 `list()` 随后报 duplicate，会话列表整体打不开。
   */
  private async mayCreateAfterResumeFailure(key: string, sessionId: string, resumeError: unknown): Promise<boolean> {
    const context = `key=${key} sessionId=${sessionId} resumeErr=${errorMessage(resumeError)}`;
    let exists: boolean | undefined;
    try {
      exists = await this.host.sessionExists(sessionId);
    } catch (probeError) {
      // 求证本身失败（持久化后端故障）：无法断言不在盘上，按存在处理
      this.logger.warn(`refusing to recreate session, existence unknown: ${context} probeErr=${errorMessage(probeError)}`);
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

  private releaseRecord(sessionId: string): void {
    this.legacyOwned.delete(sessionId);
    const agent = this.agents.get(sessionId) ?? this.legacyAgents.get(sessionId);
    this.legacyAgents.delete(sessionId);
    if (agent !== undefined) this.releasedAgents.add(agent);
  }

  private adoptRecord(record: SessionRecord): void {
    if (this.host.hostSessionControl === true || this.disposingLegacy) return;
    this.legacyOwned.add(record.sessionId);
    this.legacyAgents.set(record.sessionId, record.agent);
    this.recordViews.set(record.agent, record);
  }

  private recordFor(agent: DshAgent, sessionKey: string = this.sessionKey()): SessionRecord {
    const cached = this.recordViews.get(agent);
    if (cached !== undefined) return cached;
    const header = agent.session?.header as { agentPreset?: string } | undefined;
    const record: SessionRecord = {
      sessionKey,
      sessionId: agent.id,
      agent,
      ...(header?.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
    };
    this.recordViews.set(agent, record);
    return record;
  }

  /** 会话是否 live 由宿主的 agent 注册表说话；QQ 只做一次只读投影，不保留记录。 */
  findBySessionId(sessionId: string): SessionRecord | undefined {
    const live = this.agents.get(sessionId);
    if (this.host.hostSessionControl === true) {
      return live === undefined || this.releasedAgents.has(live) ? undefined : this.recordFor(live);
    }
    const tracked = this.legacyAgents.get(sessionId);
    if (tracked !== undefined && live !== undefined && live !== tracked) {
      this.legacyOwned.delete(sessionId);
      this.legacyAgents.delete(sessionId);
      this.releasedAgents.add(tracked);
      this.cancelPendingFor(sessionId);
      return undefined;
    }
    const agent = live ?? tracked;
    if (agent === undefined || this.releasedAgents.has(agent)) return undefined;
    const record = this.recordFor(agent);
    this.adoptRecord(record);
    return record;
  }

  private findAttachedRecord(sessionId: string): SessionRecord | undefined {
    return this.findBySessionId(sessionId);
  }

  findByAgent(agent: DshAgent): SessionRecord | undefined {
    const live = this.agents.get(agent.id);
    return live === agent && !this.releasedAgents.has(agent) ? this.recordFor(agent) : undefined;
  }

  hasLiveSession(sessionId: string): boolean {
    return this.agents.get(sessionId) !== undefined;
  }

  /**
   * 候选集与 `/sessions` 同一口径；`acceptUnlisted` 只给 `/to`（live）与 `/pull`（any）用，
   * 其它命令不得据此把不存在的会话当成目标。
   */
  async resolveSessionTarget(
    raw: string,
    options: { acceptUnlisted?: 'live' | 'any' } = {},
  ): Promise<SessionTargetResolution> {
    let entries: { id: string; title?: string }[];
    try {
      entries = (await this.listVisibleSessions()).map((session) => ({ id: session.id }));
    } catch (err) {
      this.logger.warn(`session list unavailable while resolving target: ${errorMessage(err)}`);
      entries = [];
      for (const record of this.listAcquiredSessions()) {
        const title = await sessionTitleOf(record);
        entries.push({ id: record.sessionId, ...(title === undefined ? {} : { title }) });
      }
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
      if (accepted) return { ok: true, target: { sessionId: candidate } };
    }
    return { ok: false, error: matched.error };
  }

  async ensureSessionAttached(
    sessionId: string,
    options: { verb?: string } = {},
  ): Promise<
    | { ok: true; record: SessionRecord }
    | { ok: false; reason: 'not-found' | 'locked' | 'archived' | 'failed'; message?: string }
  > {
    const existing = this.findBySessionId(sessionId);
    if (existing !== undefined) return { ok: true, record: existing };

    let opened: SwitchSessionOutcome;
    try {
      opened = await this.switchSession(sessionId, { openOnly: true });
    } catch (err) {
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

  async openSessionTarget(
    raw: string,
    options: { acceptUnlisted?: 'live' | 'any'; verb?: string } = {},
  ): Promise<SessionTargetOpenOutcome> {
    const resolved = await this.resolveSessionTarget(raw, options.acceptUnlisted === undefined ? {} : { acceptUnlisted: options.acceptUnlisted });
    if (!resolved.ok) return { ok: false, stage: 'resolve', error: resolved.error };

    const attached = await this.ensureSessionAttached(
      resolved.target.sessionId,
      options.verb === undefined ? {} : { verb: options.verb },
    );
    if (!attached.ok) {
      const message = attached.reason === 'failed' && attached.message !== undefined
        ? { message: attached.message }
        : {};
      return { ok: false, stage: 'open', target: resolved.target, reason: attached.reason, ...message };
    }
    return { ok: true, target: resolved.target, record: attached.record };
  }

  /** 全部现读宿主、不缓存：连拉两次或先看 Web 再拉，只取决于宿主此刻的状态 */
  async pullSnapshot(sessionId: string): Promise<PullSnapshot | undefined> {
    const events = await this.host.sessionLog(sessionId);
    if (events === undefined) return undefined;
    const pending = this.hasLiveSession(sessionId) ? this.interactions?.pendingUserAction(sessionId) : undefined;
    return {
      events,
      awaitingApproval: pending === 'approval',
      awaitingQuestion: pending === 'question',
    };
  }

  /** 不预先铸 id：否则 `/sessions` 会显示一条点「恢复」必然失败的当前项 */
  async remove(): Promise<void> {
    const key = this.sessionKey();
    this.clearCurrent(key);
    this.logger.info(`new session: key=${key} (current cleared; previously acquired sessions stay live)`);
  }

  public async submitPrompt(record: SessionRecord, text: string): Promise<PromptSubmission> {
    // 手打的 `@s:短id` 由宿主层换成它认的 mention；翻不动就按原文发
    const body = await translateSessionReferences(
      text.trim(),
      this.host.sessionReferences(),
      record.sessionId,
    );
    // 留档重发用：宿主没有重跑已结束一轮的 API
    record.lastPrompt = body;
    const message = this.host.createUserMessage(body);
    const running = record.agent.status === 'running';
    const steering = running && this.busyEnterBehavior() === 'steer';
    if (steering) record.agent.steer(message);
    else record.agent.followup(message);
    const placement: PromptPlacement = !running ? 'started' : steering ? 'steered' : 'queued';
    return { messageId: message.id, placement };
  }

  /** 只有显式 steer 才插话，读不到设置时也按排队 */
  private busyEnterBehavior(): 'queue' | 'steer' {
    try {
      const descriptor = this.getSettingsService()
        .describe()
        .find((entry) => entry.ns === BUSY_ENTER_SETTINGS_NS);
      return descriptor?.value?.[BUSY_ENTER_FIELD] === 'steer' ? 'steer' : 'queue';
    } catch (err) {
      this.logger.debug(`busyEnter unavailable: ${errorMessage(err)}`);
      return 'queue';
    }
  }

  public canMutateQueue(): boolean {
    return this.host.queueMutation() !== undefined;
  }

  public sessionReferencesAvailable(): boolean {
    return this.host.sessionReferences() !== undefined;
  }

  public async steerQueued(sessionId: string, itemId: string): Promise<SteerQueuedOutcome> {
    const mutation = this.host.queueMutation();
    if (mutation === undefined) return { ok: false, reason: 'failed' };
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
  public async removeQueued(sessionId: string, itemId: string): Promise<RemoveQueuedOutcome> {
    const mutation = this.host.queueMutation();
    if (mutation === undefined) return { ok: false, reason: 'failed' };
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
  isAwaitingAnswer(sessionId: string): boolean {
    return this.hasPendingQuestion(sessionId);
  }

  /** 入站文本作答：显式 answer target > 当前会话的待答问题，由会话层唯一解析目标 */
  tryAnswer(text: string): boolean {
    const explicit = this.answerTarget;
    if (explicit !== undefined) {
      if (!this.hasPendingQuestion(explicit)) {
        this.answerTarget = undefined;
      } else if (text === '') {
        return false;
      } else {
        return this.answerQuestion(explicit, text);
      }
    }
    const currentId = this.getSessionRecord()?.sessionId;
    if (currentId !== undefined && text !== '') {
      return this.answerQuestion(currentId, text);
    }
    return false;
  }

  public async replayApproval(sessionId: string): Promise<boolean> {
    return this.interactions?.replayApproval(sessionId) ?? false;
  }

  public async replayQuestion(sessionId: string): Promise<boolean> {
    return this.interactions?.replayQuestion(sessionId) ?? false;
  }

  private hasPendingQuestion(sessionId: string): boolean {
    return this.interactions?.hasPendingQuestion(sessionId) ?? false;
  }

  private answerQuestion(sessionId: string, text: string): boolean {
    return this.interactions?.answerQuestion(sessionId, text) ?? false;
  }

  /** 目标没打开时先按 id 接回但不改当前会话；打开失败如实报错，绝不 create */
  async sendTo(
    sessionId: string,
    text: string,
  ): Promise<SendToOutcome> {
    const body = text.trim();

    // 归档是界面上已有的状态，/to 不替人改它：已归档的会话直接拒发，
    // 要不要接回来由 /sessions unarchive 决定
    if (this.host.archivedSessionIds().has(sessionId)) {
      return { ok: false, reason: 'archived', sessionId };
    }

    let record = this.findAttachedRecord(sessionId);
    if (record) {
      this.touch(record);
    } else {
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
      if (!record) return { ok: false, reason: 'failed', sessionId };
    }

    if (this.hasPendingQuestion(sessionId)) {
      if (body === '') {
        this.answerTarget = sessionId;
        this.logger.info(`qqterm: answer mode armed sessionId=${sessionId}`);
        return { ok: true, kind: 'answer-mode', sessionId };
      }
      if (this.answerQuestion(sessionId, body)) return { ok: true, kind: 'answered', sessionId };
      return { ok: false, reason: 'failed', sessionId, message: '答案解析失败' };
    }

    if (body === '') return { ok: false, reason: 'empty', sessionId };

    let submitted: PromptSubmission;
    try {
      submitted = await this.submitPrompt(record, body);
    } catch (err) {
      const message = errorMessage(err);
      this.logger.warn(`/to prompt failed: sessionId=${sessionId} err=${message}`);
      return { ok: false, reason: 'failed', sessionId, message };
    }
    this.logger.info(`prompt sent via /to: sessionId=${sessionId} placement=${submitted.placement}`);
    if (submitted.placement === 'started') return { ok: true, kind: 'sent', sessionId };
    return { ok: true, kind: submitted.placement, sessionId, messageId: submitted.messageId };
  }

  /**
   * 宿主没有「重跑已结束一轮」的 API：只能拿留档再开一轮，历史里因此会多出一条相同的
   * 用户消息。
   */
  public async retryLastPrompt(sessionId?: string, promptOverride?: string): Promise<RetryPromptOutcome> {
    const record = sessionId === undefined ? this.getSessionRecord() : this.findBySessionId(sessionId);
    if (!record) return { ok: false, reason: 'no-session' };
    const prompt = promptOverride ?? record.lastPrompt;
    if (prompt === undefined || prompt.trim() === '') return { ok: false, reason: 'no-prompt' };
    let submitted: PromptSubmission;
    try {
      submitted = await this.submitPrompt(record, prompt);
    } catch (err) {
      const message = errorMessage(err);
      this.logger.warn(`/retry prompt failed: sessionId=${record.sessionId} err=${message}`);
      return { ok: false, reason: 'failed', message };
    }
    this.logger.info(`prompt resent: sessionId=${record.sessionId} placement=${submitted.placement}`);
    return { ok: true, sessionId: record.sessionId, ...submitted };
  }

  /** 创建事实不挂到记录上，随结果交给命令并入同一条回执，下一条普通消息不会重复发 */
  async promptNewSession(prompt: string): Promise<SessionPromptOutcome> {
    const opened = await this.getOrCreateResult();
    const record = opened.record;
    // 会话已经建好：提示词发不出去只说这一句，不能让回执报「没能开启会话」
    let promptError: string | undefined;
    try {
      await this.submitPrompt(record, prompt);
    } catch (err) {
      promptError = errorMessage(err);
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

  /** 解析与预检先于动指针：目标写错或不能建树时不丢当前会话 */
  async beginNewSession(input: {
    arg: string;
    workspace?: string;
    worktree: boolean;
    team: boolean;
  }): Promise<BeginNewSessionOutcome> {
    const key = this.sessionKey();
    const wantsWorktree = input.worktree || this.pendingSession.worktree;
    const workspaceTarget = input.workspace ?? '';
    let workspace: ChangeWorkspaceOutcome | undefined;
    let directory: string | undefined;
    if (input.arg !== '' || workspaceTarget !== '') {
      const resolved = workspaceTarget !== ''
        ? this.resolveWorkspace(workspaceTarget)
        : this.resolveDirectory(input.arg);
      if (!resolved.ok) return { ok: false, workspace: resolved };
      workspace = resolved;
      directory = resolved.path;
    } else if (wantsWorktree) {
      const info = await this.chatWorkspaceInfo();
      if (info !== undefined) {
        directory = info.path;
        workspace = {
          ok: true,
          title: info.title,
          ...(info.shortId === undefined ? {} : { shortId: info.shortId }),
          path: info.path,
          isNew: false,
        };
      }
    }
    if (wantsWorktree && directory !== undefined && !this.worktreeAvailableAt(directory)) {
      throw new WorktreeError('create', WORKTREE_NOT_REPO_REASON);
    }

    this.clearCurrent(key);
    if (workspace !== undefined && workspace.ok && (input.arg !== '' || workspaceTarget !== '')) {
      this.setChatDir(workspace.path);
      this.logger.info(`chat directory changed: dir=${workspace.path}`);
    }
    if (input.worktree) this.pendingSession.worktree = true;
    if (input.team) this.pendingSession.team = true;
    this.logger.info(`new session: key=${key} (current cleared; previously acquired sessions stay live)`);
    return { ok: true, ...(workspace === undefined ? {} : { workspace }) };
  }

  /**
   * `/new --background`：另开一条会话并发送提示词，不接管当前聊天。
   * 无会话时设的当前值照常应用但不消费，仍是聊天的当前值；工作树/团队开关只对这条
   * 会话生效，建好后复位。
   */
  async startBackgroundSession(input: {
    arg: string;
    workspace?: string;
    worktree: boolean;
    team: boolean;
    prompt: string;
  }): Promise<BackgroundSessionOutcome> {
    const key = this.sessionKey();
    const worktree = input.worktree || this.pendingSession.worktree;
    const team = input.team || this.pendingSession.team;
    const workspaceTarget = input.workspace ?? '';
    let workspace: ChangeWorkspaceOutcome | undefined;
    let directory: string;
    if (input.arg !== '' || workspaceTarget !== '') {
      const resolved = workspaceTarget !== ''
        ? this.resolveWorkspace(workspaceTarget)
        : this.resolveDirectory(input.arg);
      if (!resolved.ok) return { ok: false, reason: 'workspace', workspace: resolved };
      workspace = resolved;
      directory = resolved.path;
    } else {
      const info = await this.chatWorkspaceInfo();
      directory = info?.path ?? '';
      if (directory === '') return { ok: false, reason: 'no-workspace' };
      if (worktree && info !== undefined) {
        workspace = {
          ok: true,
          title: info.title,
          ...(info.shortId === undefined ? {} : { shortId: info.shortId }),
          path: info.path,
          isNew: false,
        };
      }
    }
    if (worktree && !this.worktreeAvailableAt(directory)) {
      throw new WorktreeError('create', WORKTREE_NOT_REPO_REASON);
    }
    const sessionId = mintSessionId();
    const persistedPreset = await this.resolvePersistedPreset(sessionId);
    const presetId = this.pendingSession.preset ?? persistedPreset;
    const composed = await this.composePreset(presetId);
    mkdirSync(directory, { recursive: true });
    const created = await this.spawnSession(
      key,
      sessionId,
      directory,
      composed.agentPreset,
      composed.setup,
      worktree,
    );
    this.pendingSession.worktree = false;
    this.pendingSession.team = false;

    const teamError = team ? await this.enableTeam(created.agent, key) : undefined;
    const settingWarning = await this.applyPendingSettings(created.agent, key);

    const record: SessionRecord = {
      sessionKey: key,
      sessionId,
      agent: created.agent,
      handle: created.handle,
      ...(composed.agentPreset ? { agentPreset: composed.agentPreset } : {}),
    };
    this.adoptRecord(record);
    const attachCwd = this.headerCwd(created.agent) ?? directory;
    if (attachCwd) void this.host.attachSessionToWorkspace(sessionId, attachCwd);

    // 会话已经建好：提示词发不出去只说这一句，回执照给短 id
    let promptError: string | undefined;
    try {
      await this.submitPrompt(record, input.prompt);
    } catch (err) {
      promptError = errorMessage(err);
      this.logger.warn(`background prompt failed: sessionId=${sessionId} err=${promptError}`);
    }
    this.logger.info(
      `background session started: sessionId=${sessionId} dir=${created.directory} worktree=${worktree}`,
    );

    const receipt: WorktreeReceiptFacts | undefined = created.worktree !== undefined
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

  private chatDirectory(): string {
    return this.workspace.chatDirectory();
  }

  private setChatDir(directory: string): void {
    this.workspace.setChatDir(directory);
  }

  directoryForAgent(agent: DshAgent): string | undefined {
    const record = this.findByAgent(agent);
    if (!record) return undefined;
    return this.host.sessionDirectory(record.sessionId);
  }

  /** 冷会话只能按宿主摘要的 cwd（创建时工作区），不凭空猜树路径 */
  async directoryForSession(sessionId: string): Promise<string | undefined> {
    const record = this.findBySessionId(sessionId);
    if (record !== undefined) return this.host.sessionDirectory(record.sessionId);
    const sessions = await this.host.listSessions();
    return sessions.find((session) => session.id === sessionId)?.cwd;
  }

  async currentWorkspaceInfo(): Promise<WorkspaceDetail | undefined> {
    // 运行目录偏离会话自己的工作区（cd、或会话落在树里）时按运行目录算，树里的
    // `/get a.txt` 才不会指到主仓库去；没偏离就以落点为准——`/new --dir <目录>` 之后、
    // 下一条消息之前，基准已经是新目录
    const record = this.currentRecord();
    const live = record === undefined ? undefined : this.host.sessionDirectory(record.sessionId);
    const workspace = record === undefined ? undefined : this.headerCwd(record.agent);
    const directory = live !== undefined && (workspace === undefined || !samePath(live, workspace))
      ? live
      : this.chatDirectory();
    return this.workspaceInfoOf(directory);
  }

  /** 工作区是创建时的 header.cwd，树会话的工作区仍是主仓库根；branch 属工作区，不是树运行目录 */
  async chatWorkspaceInfo(
    sessionId?: string,
  ): Promise<(WorkspaceDetail & { branch?: string }) | undefined> {
    const record = sessionId === undefined ? this.currentRecord() : this.findBySessionId(sessionId);
    const directory = record === undefined
      ? this.chatDirectory()
      : this.headerCwd(record.agent) ?? this.chatDirectory();
    const info = this.workspaceInfoOf(directory);
    // 目录已不存在时不再白跑一次 git：headOf 只会失败
    const branch = info.missing ? undefined : (await this.host.headOf(info.path))?.branch;
    return branch === undefined ? info : { ...info, branch };
  }

  private workspaceInfoOf(directory: string): WorkspaceDetail {
    return this.workspace.workspaceInfoOf(directory);
  }

  listWorkspaceInfos(): WorkspaceInfo[] {
    return this.workspace.listWorkspaceInfos();
  }

  resolveDirectory(arg: string): ChangeWorkspaceOutcome {
    return this.workspace.resolveDirectory(arg);
  }

  resolveWorkspace(arg: string): ChangeWorkspaceOutcome {
    return this.workspace.resolveWorkspace(arg);
  }

  async changeChatDirectory(
    arg: string,
  ): Promise<ChangeWorkspaceOutcome> {
    return this.workspace.changeChatDirectory(arg, this.logger);
  }

  setWorkspacePinned(workspaceId: string, pinned: boolean): void {
    this.workspace.setWorkspacePinned(workspaceId, pinned);
  }

  private listVisibleSessions(): Promise<HostSessionInfo[]> { return this.listing.listVisibleSessions(); }

  async listWorkspaceGroups(): Promise<WorkspaceGroup[]> { return this.listing.listWorkspaceGroups(); }

  async fillSessionTitles(entries: readonly { id: string; title?: string }[]): Promise<void> { return this.listing.fillSessionTitles(entries); }

  async fillSessionDetails(entries: readonly { id: string; title?: string; worktree?: boolean }[]): Promise<void> { return this.listing.fillSessionDetails(entries); }

  private loadSessionTitles(ids: readonly string[]): Promise<Map<string, string>> { return this.listing.loadSessionTitles(ids); }

  async restoreCurrentSession(): Promise<RestoreOutcome> {
    const key = this.sessionKey();
    const sessionId = this.prefs.getSessionId(key);
    if (sessionId === undefined) return { kind: 'none' };

    // 不清指针会让 `/sessions` 把死会话当冷行列出来；目录保留，下一条消息仍落在上次工作区
    if ((await this.host.sessionExists(sessionId).catch(() => undefined)) === false) {
      this.prefs.clearSessionId(key);
      this.logger.info(`启动恢复跳过：会话已不存在，已清除指针 sessionId=${sessionId}`);
      return { kind: 'none' };
    }

    // 归档会话会被宿主的 `agent/pre-step` 闸门拒绝：接回只会让 `/status` 说有会话、发消息却不动
    if (this.host.archivedSessionIds().has(sessionId)) {
      this.prefs.clearSessionId(key);
      this.logger.info(`启动恢复跳过：会话已归档，已清除指针 sessionId=${sessionId}`);
      return { kind: 'none' };
    }

    try {
      await this.getOrCreate();
    } catch (err) {
      const message = errorMessage(err);
      const locked = (err as { name?: string } | null)?.name === 'SessionAlreadyOwnedError'
        || /already ?owned|ownership|write handle/i.test(message);
      this.logger.warn(`启动恢复会话失败: sessionId=${sessionId} err=${message}`);
      return { kind: 'failed', sessionId, locked, message };
    }
    this.logger.info(`启动已恢复会话: sessionId=${sessionId}`);
    return { kind: 'ok', sessionId };
  }

  async switchSession(
    sessionId: string,
    options: { openOnly?: boolean } = {},
  ): Promise<SwitchSessionOutcome> {
    const key = this.sessionKey();
    const openOnly = options.openOnly === true;

    // 归档即不可用：恢复前先取消归档，失败不动映射；`/to` 不替人改归档状态
    const unarchived = this.host.archivedSessionIds().has(sessionId);
    if (unarchived && openOnly) return { ok: false, reason: 'archived' };
    if (unarchived) {
      const restored = await this.host.unarchiveSession(sessionId);
      if (!restored.ok) {
        this.logger.warn(`session resume refused: id=${sessionId} 取消失败=${restored.reason}`);
        return {
          ok: false,
          reason: 'failed',
          message: `该会话已归档，取消归档失败: ${restored.message ?? restored.reason ?? '未知原因'}`,
        };
      }
    }

    const existing = this.findBySessionId(sessionId);
    if (existing) {
      this.touch(existing);
      this.adoptRecord(existing);
      if (!openOnly) {
        this.setCurrent(key, sessionId);
        this.setChatDir(this.headerCwd(existing.agent) ?? this.host.sessionDirectory(sessionId) ?? this.chatDirectory());
      }
      this.logger.info(`session switched (already acquired): key=${key} sessionId=${sessionId}`);
      return unarchived ? { ok: true, unarchived: true } : { ok: true };
    }

    let agent: DshAgent;
    let handle: DshAgentHandle | undefined;

    const live = this.agents.get(sessionId);
    if (live) {
      agent = live;
    } else {
      if (this.host.hostSessionControl === true && this.host.resolveSessionAgent !== undefined) {
        const resolved = await this.host.resolveSessionAgent(sessionId);
        if (!resolved.ok) {
          this.logger.warn(`host session resolve failed: key=${key} target=${sessionId} reason=${resolved.reason} ${resolved.message ?? ''}`);
          return resolved.reason === 'not-found'
            ? { ok: false, reason: 'not-found' }
            : resolved.reason === 'locked'
              ? { ok: false, reason: 'locked' }
              : { ok: false, reason: 'failed', ...(resolved.message === undefined ? {} : { message: resolved.message }) };
        }
        agent = resolved.agent as DshAgent;
      } else {
        // undefined = 宿主没有 stat 能力，按存在处理，交给 resume 判定
        const exists = await this.host.sessionExists(sessionId);
        if (exists === false) return { ok: false, reason: 'not-found' };
        const presetId = await this.resolvePersistedPreset(sessionId);
        const composed = await this.composePreset(presetId);
        try {
          const resumeOptions = this.agentOptionsFor();
          const resumed = await this.agents.resume({
            resumeSessionId: sessionId,
            agentOptions: resumeOptions,
            ...(composed.setup ? { setup: composed.setup } : {}),
          });
          agent = resumed.agent;
          handle = resumed;
          try {
            await this.restoreWorktree(agent, this.host.sessionDirectory(sessionId) ?? this.chatDirectory());
          } catch (err) {
            await handle.dispose().catch(() => {});
            return { ok: false, reason: 'failed', message: errorMessage(err) };
          }
        } catch (err) {
          const raw = errorMessage(err);
          const locked = (err as { name?: string } | null)?.name === 'SessionAlreadyOwnedError'
            || /already ?owned|ownership|write handle/i.test(raw);
          this.logger.warn(`session switch failed: key=${key} target=${sessionId} err=${raw}`);
          return locked
            ? { ok: false, reason: 'locked' }
            : { ok: false, reason: 'failed', message: raw };
        }
      }
    }

    const directory = this.host.sessionDirectory(sessionId) ?? this.chatDirectory();
    if (!openOnly) {
      this.setCurrent(key, sessionId);
      this.setChatDir(this.headerCwd(agent) ?? directory);
    }
    const attachCwd = this.headerCwd(agent) ?? directory;
    if (attachCwd) void this.host.attachSessionToWorkspace(sessionId, attachCwd);

    this.adoptRecord({ sessionKey: key, sessionId, agent, ...(handle ? { handle } : {}) });
    this.logger.info(`session switched: key=${key} sessionId=${sessionId} acquired=${handle ? 'owned' : 'borrowed'}`);
    return unarchived ? { ok: true, unarchived: true } : { ok: true };
  }

  async handleSessionArchived(sessionId: string): Promise<void> {
    const keys = new Set<string>(this.currentByKey.keys());
    for (const [key] of this.prefs.sessionIdEntries()) keys.add(key);
    let cleared = 0;
    for (const key of keys) {
      if (this.currentSessionId(key) !== sessionId) continue;
      this.clearPointer(key);
      cleared += 1;
    }
    const legacy = this.legacyOwned.has(sessionId);
    const held = legacy ? this.findBySessionId(sessionId) : undefined;
    this.releaseRecord(sessionId);
    this.cancelPendingFor(sessionId);
    if (held !== undefined) {
      held.agent.cancel({ kind: 'user' });
      if (held.handle) await held.handle.dispose().catch(() => {});
    }
    this.logger.info(`session archived externally: id=${sessionId} pointers=${cleared}`);
  }

  /**
   * 先释放本进程的 agent 再调宿主归档：归档闸门检查 `workspace/session-activity`，自己的
   * agent 还活着会被判成活跃。失败不动映射，聊天上下文保持原样。
   */
  async archiveSession(sessionId: string): Promise<ArchiveSessionOutcome> {
    if (this.host.archivedSessionIds().has(sessionId)) return { ok: true, alreadyArchived: true };

    // 宿主派发的归档事件可能先清掉指针，回执要按归档前状态判断当前聊天是否切走
    const key = this.sessionKey();
    const wasCurrent = this.currentSessionId(key) === sessionId;

    const legacy = this.legacyOwned.has(sessionId);
    const held = legacy ? this.findBySessionId(sessionId) : undefined;
    if (legacy && held?.handle) await held.handle.dispose().catch(() => {});
    this.releaseRecord(sessionId);
    this.cancelPendingFor(sessionId);
    const outcome = await this.host.archiveSession(sessionId);
    if (!outcome.ok) {
      this.logger.warn(`session archive failed: id=${sessionId} reason=${outcome.reason ?? 'unknown'} ${outcome.message ?? ''}`);
      return outcome;
    }


    if (wasCurrent) {
      this.clearCurrent(key);
    }

    this.logger.info(`session archived: id=${sessionId} clearedCurrent=${wasCurrent}`);
    return { ok: true };
  }

  async unarchiveSession(sessionId: string): Promise<ArchiveSessionOutcome> {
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

  private cancelPendingFor(sessionId: string): void {
    if (this.answerTarget === sessionId) this.answerTarget = undefined;
    // 确认卡按聊天只留一张，会话一变就作废，免得点下去停掉别的会话
    this.interactions?.cancelPending(sessionId);
  }

  /** 挂起的提问 / 审批交回宿主；重发卡片没有宿主等价物，只能清掉定时器 */
  private handoffPendingFor(sessionId: string): void {
    if (this.answerTarget === sessionId) this.answerTarget = undefined;
    this.interactions?.handoffPending(sessionId);
  }

  /**
   * 只转交宿主命令登记簿，成败与 busy 都由宿主判：插件前置检查状态既可能假阳性
   * 又有 TOCTOU，还与 Web 端行为不一致。
   */
  async runHostCommand(
    sessionId: string,
    name: string,
    args: readonly string[] = [],
  ): Promise<HostCommandRun> {
    const record = this.findBySessionId(sessionId);
    if (record === undefined) return { kind: 'unsupported' };
    const commands = this.commands;
    if (commands.find(record.sessionId, name) === undefined) return { kind: 'unsupported' };
    const line = args.length === 0 ? `/${name}` : `/${name} ${args.join(' ')}`;

    try {
      const executed = await commands.execute(record.sessionId, line, [], new AbortController().signal);
      if (executed === undefined) return { kind: 'unsupported' };
      const { kind, text } = executed.result;
      return text === undefined ? { kind } : { kind, text };
    } catch (err) {
      const message = errorMessage(err);
      this.logger.warn(`host command failed: name=${name} err=${message}`);
      return { kind: 'threw', message };
    }
  }

  async disposeAll(): Promise<void> {
    this.currentByKey.clear();
    const owned = [...this.legacyOwned];
    this.legacyOwned.clear();
    this.disposingLegacy = true;
    try {
    for (const id of owned) {
      const held = this.findBySessionId(id);
      if (held !== undefined && held.handle !== undefined) {
        this.cancelPendingFor(id);
        this.releasedAgents.add(held.agent);
        held.agent.cancel({ kind: 'user' });
        await held.handle.dispose().catch(() => {});
      } else {
        this.handoffPendingFor(id);
      }
    }
    } finally {
      this.disposingLegacy = false;
    }
    this.legacyAgents.clear();
    for (const agent of this.agents.list()) {
      if (!this.releasedAgents.has(agent) && !owned.includes(agent.id)) this.handoffPendingFor(agent.id);
    }
    this.logger.info(`all QQ session views released; host agents untouched (owned=${owned.length})`);
  }

  get size(): number {
    if (this.host.hostSessionControl === true) return this.agents.list().filter((agent) => !this.releasedAgents.has(agent)).length;
    return this.legacyOwned.size;
  }
}

function extractMessageText(
  message: SessionEventLike['message'],
): string {
  const blocks = message?.content;
  if (!blocks || !Array.isArray(blocks)) return '';

  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}
