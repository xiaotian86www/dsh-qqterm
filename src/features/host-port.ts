/**
 * 宿主端口 — 功能层对宿主能力的全部需求。
 *
 * 功能层只认这里的中性类型；宿主层负责把 SDK 对象、事件与错误翻译成这些形状。
 * 宿主服务对象、投影字符串键、平台协议都留在适配层，不进入这里。
 */

export interface AdapterLogger {
  info(msg: string): void;
  warn(msg: string): void;
  debug?(msg: string): void;
}

/** 宿主模型选择投影（只保留功能层关心的字段） */
export interface HostModelSelectionState {
  readonly lastUsed?: HostSelection | null;
  readonly pending?: HostSelection | null;
}

/** 宿主净检出投影的一项 */
export interface HostWorktreeCreation {
  readonly worktree: CreatedWorktreeLike;
  readonly owned: boolean;
}

/** 宿主团队投影的开关 */
export interface HostTeamProjection {
  readonly enabled?: boolean;
}

/** 宿主问答题投影里仍在等的一项 */
export interface HostPendingQuestion {
  callId: string;
  questions: readonly unknown[];
}

/** 宿主问答请求（适配层已把 agent 作用域换算成会话 id，并交还 next 委托链） */
export interface HostQuestionOption { label: string; description?: string }
export interface HostQuestion { id: string; header?: string; question: string; options?: HostQuestionOption[]; multiSelect?: boolean }
export interface HostQuestionAnswer { id: string; selected: string[]; custom?: string }
export interface HostQuestionResult { answers: HostQuestionAnswer[] }
export interface HostQuestionRequest {
  readonly sessionId: string;
  readonly questions: HostQuestion[];
  readonly signal?: AbortSignal;
  /** 交回链上其它 answerer（如 Web 弹窗） */
  readonly next: () => Promise<HostQuestionResult>;
}

/** 宿主审批 outcome 的闭合集合 */
export type HostApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';
export interface HostApprovalRequest {
  readonly sessionId: string;
  readonly toolName: string;
  readonly callId?: string;
  /** 适配层从会话日志找回的被 gate 命令 */
  readonly command?: string;
  readonly reason?: string;
  readonly signal?: AbortSignal;
  readonly next: () => Promise<HostApprovalOutcome>;
}

/** 会话事件的消息内容（工具结果/文本提取用） */
export interface SessionMessageBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}
export interface SessionEventMessage {
  content?: readonly SessionMessageBlock[];
  [key: string]: unknown;
}
export interface SessionUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  [key: string]: unknown;
}
export interface SessionEventData {
  usage?: SessionUsage;
  [key: string]: unknown;
}
/** 会话日志的一条事件 */
export interface SessionEvent {
  type: string;
  seq?: number;
  time?: number;
  data?: SessionEventData;
  message?: SessionEventMessage;
}

/** 会话日志里的宿主事件（/pull 与事件类型共用同一种形状） */
export interface HostSessionEvent extends SessionEvent {
  seq: number;
}

/** 宿主工具注册表投影出的展示视图（功能层只按这几种卡片排版） */
export type HostToolResultView =
  | { card: 'generic'; title?: string; content?: ReadonlyArray<{ type: string; text?: string }> }
  | { card: 'terminal'; title?: string; output?: string; exitCode?: number }
  | { card: 'diff'; title?: string; diffs: ReadonlyArray<unknown> }
  | { card: 'read'; title?: string; path?: string; content?: ReadonlyArray<{ type: string; text?: string }> };

/** 宿主会话在一次请求 / 选择里用的模型与思考强度 */
export interface HostSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

/** 宿主本次请求头（model/reasoning 的来源之一） */
export interface AgentRequestHeader {
  config?: {
    provider?: string;
    model?: string;
    reasoningEffort?: string;
  };
  adapterDefaults?: {
    reasoningEffort?: boolean;
  };
}

/** 宿主 agent 状态（功能层只区分是否在生成） */
export type AgentStatus = 'idle' | 'running' | 'stopped';

/** 宿主 agent 释放原因（透传给宿主 cancel） */
export interface AgentCancelCause {
  readonly kind: string;
}

/** 宿主 live agent 的不透明身份 token */
export type AgentToken = object;

/** agent 释放事件：token 与 liveToken/create/resume 返回的是同一身份 */
export interface AgentDisposedEvent {
  sessionId: string;
  token: AgentToken;
}

/** 创建/恢复会话时传给宿主的响应式模型参数 */
export interface AgentOptions {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

/** 宿主 agent 的 preset 挂载钩子 */
export type AgentSetup = (agentCtx: unknown) => Promise<void> | void;

/** 新建会话选项：meta 落到会话 header，agentOptions 是响应式默认模型 */
export interface AgentCreateOptions {
  sessionId: string;
  meta: {
    cwd: string;
    agentPreset?: string;
    [key: string]: unknown;
  };
  agentOptions: AgentOptions;
  setup?: AgentSetup;
}

/** 恢复会话选项 */
export interface AgentResumeOptions {
  resumeSessionId: string;
  agentOptions: AgentOptions;
  setup?: AgentSetup;
}

/** create/resume 返回的句柄：token 用于身份与操作，dispose 只负责自己创建的会话 */
export interface AgentHandle {
  readonly token: AgentToken;
  dispose(): Promise<void>;
}

/** 宿主 inbox 的一项排队消息 */
export interface AgentInboxItem {
  readonly id: string;
}
export interface AgentInbox {
  readonly nextTurn: readonly AgentInboxItem[];
  readonly nextStep: readonly AgentInboxItem[];
}

/** 宿主斜杠命令执行结果 */
export interface HostCommandResult {
  kind: 'success' | 'error';
  text?: string;
}
export interface HostCommandExecution {
  result: HostCommandResult;
}

/** 权限预设目录条目 */
export interface PermissionPresetInfo {
  value: string;
  name?: string;
  description?: string;
  defaultable: boolean;
}

/** 宿主思考强度元数据（efforts 为空表示不支持） */
export interface HostReasoningInfo {
  efforts?: readonly { id?: string; name?: string; description?: string }[];
  defaultEffort?: string;
}

/** 宿主模型 provider / model 目录条目 */
export interface HostModelProvider {
  readonly id: string;
  readonly name?: string;
}
export interface HostModelEntry {
  readonly id: string;
  readonly name?: string;
}

/** 宿主会话工作区快照（供 /sessions 分组展示） */
export interface HostWorkspaceInfo {
  id: string;
  title: string;
  path: string;
  /** 该工作区的会话记账（顺序即侧边栏顺序） */
  sessionIds: readonly string[];
}

/** 排队消息改成插话的结果（只暴露命令要区分的三种） */
export type QueueSteerOutcome =
  | { ok: true }
  | { ok: false; reason: 'not-found' | 'steer-unavailable' | 'failed'; message?: string };

/** 删除排队消息的结果：宿主只区分「已不在队列」与其它失败 */
export type QueueRemoveOutcome =
  | { ok: true }
  | { ok: false; reason: 'not-found' | 'failed'; message?: string };

/** 归档 / 取消归档的结果（宿主错误已归一成可展示的文案） */
export type SessionArchiveOutcome =
  | { ok: true }
  | {
    ok: false;
    /** not-found = 会话不存在；busy = 有工作未停；unavailable = 部署没有工作区服务 */
    reason: 'not-found' | 'busy' | 'failed' | 'unavailable';
    message?: string;
  };

/** 修改会话标题的结果（宿主错误已归一成可展示的文案） */
export type SessionRenameOutcome =
  | { ok: true; title: string }
  | {
    ok: false;
    /** invalid = 标题被规范化成空；not-live = 会话已关闭 */
    reason: 'invalid' | 'not-live' | 'failed';
    message?: string;
  };

/** 宿主侧会话摘要（字段对齐 SessionHeader，供列表/删除使用） */
export interface HostSessionInfo {
  readonly id: string;
  /** 创建时间（Unix epoch ms；缺失按 0） */
  readonly createdAt: number;
  /** 最近人类消息时间（Unix epoch ms） */
  readonly updatedAt: number;
  /** 会话创建时的绝对工作目录 */
  readonly cwd?: string;
  /** 派生来源会话（fork / subagent） */
  readonly parentSession?: string;
  /** 是否含 fork 继承前缀 */
  readonly isSeeded: boolean;
  /** 子 agent 会话标记 */
  readonly origin?: 'subagent';
  /** 是否正被宿主进程内的 agent 占用 */
  readonly live: boolean;
  /** 是否还是空白会话 */
  readonly blank: boolean;
}

/** 会话 header 的最小结构（只读插件关心的字段；agentPreset 在 header 顶层） */
export interface SessionHeaderLike {
  agentPreset?: string;
  cwd?: string;
  [key: string]: unknown;
}

/** 目录所在仓库的 HEAD（分支可能没有：detached HEAD） */
export interface RepoHead {
  readonly commit: string;
  readonly branch?: string;
}

/** 宿主建出来的检出 */
export interface CreatedWorktreeLike {
  readonly path: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly repositoryRoot: string;
}

/**
 * agent 端口：功能层对宿主 live agent 的全部操作，都按不透明 token / sessionId 调用。
 * SessionRecord 只持有 token 与 create/resume 拿到的 handle，不持有宿主 agent 对象。
 */
export interface AgentPort {
  /** 取进程内 live agent 的不透明身份 token；没有返回 undefined */
  liveToken(sessionId: string): AgentToken | undefined;
  /** 某 token 是否仍在生成（'running'）；拿不到状态返回 undefined */
  status(token: AgentToken): AgentStatus | undefined;
  /** 中止该 token 的生成 */
  cancel(token: AgentToken, cause: AgentCancelCause): void;
  /** 以用户消息插话（下一步消费），返回消息 id */
  steer(token: AgentToken, text: string): string;
  /** 以用户消息排队到本轮之后，返回消息 id */
  followup(token: AgentToken, text: string): string;
  /** 写入会话的模型选择（下一轮生效） */
  selectModel(token: AgentToken, selection: HostSelection): void;
  /** 读该 token 最近一次请求头 */
  requestHeader(token: AgentToken): AgentRequestHeader | undefined;
  /** 读该 token 的 inbox（排队项与下一步项） */
  inbox(token: AgentToken): AgentInbox;
  /** 会话创建时的目录（header.cwd） */
  headerCwd(token: AgentToken): string | undefined;
  /** 订阅宿主 agent 被释放事件；token 与 liveToken/create/resume 同一身份 */
  onDisposed(handler: (event: AgentDisposedEvent) => void): void;
  /** 新建会话并挂 preset/setup */
  create(options: AgentCreateOptions): Promise<AgentHandle>;
  /** 取回已有会话并挂 preset/setup */
  resume(options: AgentResumeOptions): Promise<AgentHandle>;
}

export interface HostPort {
  /** 会话事件读取（宿主 snapshotEvents） */
  sessionEvents(sessionId: string): readonly SessionEvent[];
  /** 读一条会话的完整日志（克隆、经回放校验；不 attach、不 resume、不争写所有权） */
  sessionLog(sessionId: string): Promise<readonly HostSessionEvent[] | undefined>;
  /** 宿主问答题投影里仍在等的问题 */
  pendingQuestions(sessionId: string): Promise<readonly HostPendingQuestion[] | undefined>;
  /** 会话 header 读取（取 agentPreset 等） */
  sessionHeader(sessionId: string): Promise<SessionHeaderLike | undefined>;
  /** 会话是否存在于持久化层；后端故障时抛错 */
  sessionExists(sessionId: string): Promise<boolean>;
  /** 将会话挂载到其 cwd 对应的工作区；fail-soft 不抛出 */
  attachSessionToWorkspace(sessionId: string, cwd: string): void;
  /** 列出宿主持久化的全部会话（不过滤归档） */
  listSessions(): Promise<HostSessionInfo[]>;
  /** 批量读取会话标题；失败按会话隔离，绝不抛错 */
  sessionTitles(ids: readonly string[]): Promise<Map<string, string>>;
  /** 会话有没有建过工作树（日志投影非空）；查不到返回 undefined */
  sessionWorktree(sessionId: string): Promise<boolean | undefined>;
  /** 修改一个仍然存活的会话的标题 */
  renameSession(sessionId: string, title: string): SessionRenameOutcome;
  /** 归档一个会话（stopActivity，让宿主先停掉该会话上的工作） */
  archiveSession(sessionId: string): Promise<SessionArchiveOutcome>;
  /** 取消归档（幂等） */
  unarchiveSession(sessionId: string): Promise<SessionArchiveOutcome>;
  /** 当前归档集（同步读） */
  archivedSessionIds(): ReadonlySet<string>;
  /** 当前置顶集（最近置顶在前）；无能力时为空集 */
  pinnedSessionIds(): ReadonlySet<string>;
  /** 宿主的工作区列表（顺序即侧边栏顺序） */
  workspaceList(): HostWorkspaceInfo[];
  /** 部署是否有 workspaceRegistry */
  workspaceRegistryAvailable(): boolean;
  /** 默认工作区目录：宿主默认项目，其次启动目录；都没有返回 undefined */
  defaultWorkspacePath(): string | undefined;
  /** 会话当前生效的工作目录（含运行期 cd），拿不到返回 undefined */
  sessionDirectory(sessionId: string): string | undefined;
  /** 该会话名下仍在跑的后台任务数 */
  liveJobCount(sessionId: string): number;
  /** 请求停止该会话名下的后台任务，返回受理数量 */
  killLiveJobs(sessionId: string): number;
  /** 部署是否有 worktrees 服务 */
  worktreesAvailable(): boolean;
  /** 部署是否有 agentTeams 服务 */
  teamsAvailable(): boolean;
  /** 宿主 agent 被释放（会话结束/卸载）—— 见 {@link AgentPort.onDisposed} */
  onSessionArchived(handler: (sessionId: string) => void): void;
  /** 注册问答通道：返回 undefined 表示不认领这题 */
  onQuestionRequest(handler: (request: HostQuestionRequest) => Promise<HostQuestionResult | undefined> | undefined): void;
  /** 注册审批通道：返回 undefined 表示不认领这条 */
  onApprovalRequest(handler: (request: HostApprovalRequest) => Promise<HostApprovalOutcome | undefined> | undefined): void;
  /** 会话日志新增事件（出站路由按事件顺序发往 QQ） */
  onSessionEvent(
    handler: (
      sessionId: string,
      event: { type: string; data: Record<string, unknown> },
    ) => void,
  ): void;
  /** 部署默认 preset id（无 preset 注册表返回 undefined） */
  defaultAgentPresetId(): string | undefined;
  /** 列出可用 preset */
  listAgentPresets(): Promise<Array<{ id: string; name?: string; description?: string; broken?: string; isDefault?: boolean }>>;
  /** 校验 preset 并加载（broken 可由调用方拒绝） */
  resolveAgentPreset(id?: string): Promise<{ id: string; broken?: string }>;
  /** 挂载 preset 到新 agent 的上下文 */
  mountAgentPreset(agentCtx: unknown, id: string): Promise<void>;
  /** 写部署默认 preset */
  saveDefaultAgentPreset(id: string): Promise<void>;
  /** 可切换的权限预设目录（含 defaultable 标记） */
  listPermissionPresets(): PermissionPresetInfo[];
  /** 部署默认权限预设（读坏时宿主抛错） */
  defaultPermissionPreset(): string;
  /** 写部署默认权限预设 */
  saveDefaultPermissionPreset(preset: string): Promise<void>;
  /** 会话当前生效的权限预设 */
  sessionPermissionPreset(sessionId: string): string;
  /** 切换会话当前生效的权限预设 */
  setSessionPermissionPreset(sessionId: string, preset: string): void;
  /** 打开/关闭某会话的团队模式（写会话日志投影） */
  setSessionTeamEnabled(sessionId: string, enabled: boolean): Promise<void>;
  /** 会话团队投影：undefined = 无投影；else 是否开启 */
  sessionTeamEnabled(sessionId: string): boolean | undefined;
  /** 会话模型选择投影（宿主 modelSelection）；读不到返回 undefined */
  modelSelectionState(sessionId: string): HostModelSelectionState | undefined;
  /** 会话建过的检出（宿主 worktree 投影，创建顺序） */
  worktreeCreations(sessionId: string): readonly HostWorktreeCreation[];
  /** 部署默认模型选择 */
  defaultModelSelection(): HostSelection | undefined;
  /** 写部署默认模型选择 */
  saveDefaultModelSelection(selection: HostSelection): Promise<void>;
  /** 模型 provider 目录 */
  listModelProviders(): readonly HostModelProvider[];
  /** 某 provider 的模型目录 */
  listProviderModels(providerId: string): Promise<readonly HostModelEntry[]>;
  /** 模型思考强度元数据；不支持或服务缺失返回 undefined */
  modelReasoning(providerId: string, model: string): Promise<HostReasoningInfo | undefined>;
  /** 跨会话引用翻译（宿主 mention）；服务缺失或失败原样返回 */
  translateSessionReferences(sessionId: string, text: string): Promise<string>;
  /** 部署是否有跨会话引用翻译能力 */
  sessionReferencesAvailable(): boolean;
  /** 生成中收到新消息时的宿主行为；读不到按 queue */
  busySubmitMode(): 'queue' | 'steer';
  /** 部署是否有排队消息改写入口 */
  queueMutationAvailable(): boolean;
  /** 把一条仍在 next-turn 的排队消息改成插话 */
  steerQueuedPrompt(sessionId: string, itemId: string): Promise<QueueSteerOutcome>;
  /** 删除一条仍在 next-turn 的排队消息 */
  removeQueuedPrompt(sessionId: string, itemId: string): Promise<QueueRemoveOutcome>;
  /** 目录所在仓库的 HEAD（分支名 + 提交）；服务缺失/非仓库返回 undefined */
  headOf(directory: string): Promise<RepoHead | undefined>;
  /** 在会话名下创建 worktree */
  createWorktree(
    sessionId: string,
    request?: { name?: string; from?: string },
    signal?: AbortSignal,
    onPhase?: (phase: 'prepare' | 'checkout') => void,
  ): Promise<CreatedWorktreeLike>;
  /** 恢复会话名下已有的 worktree */
  restoreWorktree(
    sessionId: string,
    request: CreatedWorktreeLike,
    signal?: AbortSignal,
  ): Promise<{ path: string; branchRecreated: boolean }>;
  /** 把一条工具结果交给宿主工具注册表投影成展示视图 */
  presentToolResult(sessionId: string, name: string, rawArgs: string, data: unknown): HostToolResultView | undefined;
  /** 宿主命令登记簿是否有这条命令 */
  hasHostCommand(sessionId: string, name: string): boolean;
  /** 执行宿主斜杠命令；登记簿无此命令返回 undefined */
  executeHostCommand(
    sessionId: string,
    line: string,
    attachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<HostCommandExecution | undefined>;
}
