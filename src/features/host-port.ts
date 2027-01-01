import type { ModelPort, ModelSelection } from './model-port.ts';
import type { SchedulePort } from './schedule-port.ts';
import type { DshAgentRegistry } from './session/types.ts';

export interface AdapterLogger {
  info(msg: string): void;
  warn(msg: string): void;
  debug?(msg: string): void;
}

/** agent-presets 服务接口（可选）：部署里没有 agent-preset-registry 时整个注册表不存在 */
export interface AgentPresetsLike {
  readonly defaultId: string;
  resolve(id?: string): Promise<{ id: string; broken?: string }>;
  mount(agentCtx: unknown, id?: string): Promise<unknown>;
  list(): Promise<Array<{ id: string; name?: string; description?: string; broken?: string; isDefault?: boolean }>>;
}

/** dsh-settings 服务接口（写 profile 配置的唯一入口） */
export interface SettingsLike {
  /** 合并写入某个插件条目的 volatile 字段（expectedRevision 省略时不做冲突检查） */
  update(ns: string, patch: Record<string, unknown>, expectedRevision?: number): Promise<void>;
  /** 读出各命名空间的生效值（只读；宿主 ui-conversation 的 busyEnter 从这里取） */
  describe(): readonly SettingsDescriptorLike[];
}

/** 只取读 busyEnter 需要的字段 */
export interface SettingsDescriptorLike {
  readonly ns: string;
  readonly value?: Record<string, unknown>;
}

/** permission-presets 服务接口：一个预设 = 沙箱模式 + 审批策略；names 除配置表外，Auto 审查集成在线时还多一个 auto。 */
export interface PermissionPresetsLike {
  readonly names: readonly string[];
  /** 未来会话的默认预设（会话还没起来时按它展示当前值） */
  readonly defaultPreset: string;
  current(sessionId: string): string;
  /** 未知名字抛错 */
  set(sessionId: string, name: string): void;
  /** 可选；缺失时按 id 展示 */
  optionOf?(name: string): { value: string; name?: string; description?: string };
  /**
   * 宿主的权限目录投影（可选）
   *
   * `options` 是会话里能选的（含在线 auto），`defaultOptions` 才是能当
   * **部署默认** 的配置预设——宿主 defaultSettings 只认配置表里的键。
   */
  catalog?(): {
    options: Array<{ value: string; name?: string; description?: string }>;
    defaultOptions: Array<{ value: string; name?: string; description?: string }>;
    defaultPreset: string;
  };
}

/**
 * 宿主 `sessionReferenceResolver` 的候选（只取用得到的两个字段）。
 *
 * mention 是不透明字符串，编码由宿主决定；插件只做匹配，不拼。
 */
export interface SessionMentionCandidate {
  sessionId: string;
  mention: string;
}

export interface SessionReferenceResolverLike {
  remoteExportCandidates(
    agent: unknown,
    query: string,
    signal: AbortSignal,
  ): Promise<readonly SessionMentionCandidate[]>;
}

/** 用户输入的会话目标解析结果；候选范围与短 id 规则由宿主决定。 */
export type HostSessionTargetLookup =
  | { ok: true; id: string }
  | {
    ok: false;
    reason: 'empty' | 'numeric' | 'too-short' | 'not-found' | 'ambiguous';
    input: string;
    count?: number;
  };

/** 用户输入的工作区目标解析结果；候选范围与短 id 规则由宿主决定。 */
export type HostWorkspaceTargetLookup =
  | { ok: true; workspace: WorkspaceInfo }
  | {
    ok: false;
    reason: 'empty' | 'too-short' | 'not-found' | 'ambiguous';
    input: string;
    count?: number;
    matches?: readonly string[];
  };
export interface HostSessionEvent {
  seq: number;
  type: string;
  data?: unknown;
}

/** 宿主转交给功能层的提问请求（只携带回答所需字段，不暴露宿主 agent/session） */
export interface HostUserQuestionOption {
  label: string;
  description?: string;
}

export interface HostUserQuestion {
  id: string;
  header?: string;
  question: string;
  options?: HostUserQuestionOption[];
  multiSelect?: boolean;
}

export interface HostUserQuestionAnswer {
  id: string;
  selected: string[];
  custom?: string;
}

export interface HostUserQuestionRequest {
  questions: HostUserQuestion[];
  sessionId?: string;
  signal?: AbortSignal;
}

export interface HostUserQuestionResult {
  answers: HostUserQuestionAnswer[];
}

/** 宿主转交给功能层的审批请求；命令原文与关联 id 已由适配层归一 */
export interface HostApprovalRequest {
  sessionId?: string;
  toolName: string;
  callId?: string;
  command?: string;
  reason?: string;
  signal?: AbortSignal;
}

export type HostApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

/** 功能层注册的提问 / 审批处理器：不接管时必须调用 next 交还宿主 waterfall 链 */
export interface HostRequestHandlers {
  question(
    request: HostUserQuestionRequest,
    next: () => Promise<HostUserQuestionResult>,
  ): Promise<HostUserQuestionResult>;
  approval(
    request: HostApprovalRequest,
    next: () => Promise<HostApprovalOutcome>,
  ): Promise<HostApprovalOutcome>;
}

export type HostSessionAgentOutcome =
  | { ok: true; agent: unknown }
  | { ok: false; reason: 'not-found' | 'locked' | 'failed'; message?: string };

export type HostCreateSessionOutcome =
  | { ok: true; sessionId: string; agentPreset?: string }
  | { ok: false; reason: 'failed' | 'locked' | 'not-found'; message?: string };

export interface HostSessionPort {
  /** 宿主是否真的提供 sessionController 的 resolve/create/cancel；缺省视为没有，走旧注册表路径。 */
  readonly hostSessionControl?: boolean;
  /** 会话代理注册表：对外提供的会话与请求使用同一套会话标识。 */
  agents?(): DshAgentRegistry;
  /** 生成一个新的会话 id。 */
  mintSessionId(): string;
  /**
   * 让宿主登记或恢复一个普通会话并返回其 live agent。仅 web 组合包提供；
   * QQ 不再自己 acquire/resume，agent 的生命周期和写所有权归宿主。
   */
  resolveSessionAgent?(sessionId: string): Promise<HostSessionAgentOutcome>;
  /** 让宿主创建一个会话；返回宿主分配的 id 与生效的 preset。 */
  createHostSession?(options: { cwd?: string; sessionId?: string; agentPreset?: string }): Promise<HostCreateSessionOutcome>;
  /** 请求宿主取消会话当前工作；不获取或持有 agent。 */
  cancelSession?(sessionId: string): Promise<{ ok: boolean; message?: string }>;
  sessionEvents(sessionId: string): Promise<readonly unknown[]>;
  /**
   * 读一条会话的完整日志（克隆、经回放校验；不 attach、不 resume、不争写所有权）。
   *
   * 会话不存在、服务缺失或回放校验失败都返回 undefined：调用方只把它当
   * 「这次读不到」，不据此重建会话。
   */
  sessionLog(sessionId: string): Promise<readonly HostSessionEvent[] | undefined>;
  /** 会话不存在、服务缺失或读取失败返回 undefined */
  sessionHeader(sessionId: string): Promise<SessionHeaderLike | undefined>;
  /**
   * 会话是否存在于持久化层。
   *
   * 后端故障时抛错（求证失败 ≠ 不存在）：那正是重建已存在会话、撞出重复 id 的根因。
   */
  sessionExists(sessionId: string): Promise<boolean>;
  /**
   * 列出宿主持久化的全部会话；`updatedAt` / `blank` 取自
   * `sessionController.list()`（Web 侧栏同一份摘要）。
   * 后端故障不抛错：适配层记日志并返回空数组，调用方按「这次列不出会话」降级。
   *
   * 注意：宿主列表**不过滤归档、不按 Web 的可见性裁剪**（live / cwd / blank
   * 的取舍由调用方决定），调用方要自己按 {@link archivedSessionIds} 区分。
   */
  listSessions(): Promise<HostSessionInfo[]>;
  /** 与 `/sessions` 列表同一口径的可见会话。 */
  listVisibleSessions(currentId?: string): Promise<HostSessionInfo[]>;
  /**
   * 把用户输入的会话短 id（可缩写）解析成规范短 id。
   * `acceptUnlisted` 只给 /to（live）与 /pull（any）用，其它命令不得据此把不存在的会话当成目标。
   */
  resolveSessionTarget(raw: string, options?: { current?: string; acceptUnlisted?: 'live' | 'any' }): Promise<HostSessionTargetLookup>;
  /**
   * 批量读取会话标题（日志里的 `session/title` 最新值）。
   *
   * 标题是展示性数据：任何失败都按会话隔离并返回已有结果，绝不抛错。
   */
  sessionTitles(ids: readonly string[]): Promise<Map<string, string>>;
  /**
   * 会话有没有建过工作树（日志里 worktree 投影的 created 非空）。
   *
   * 经 `sessionQuery.observeSession` 读取并释放观测租约，冷会话也能答且不 attach。
   * 读取接口缺失、会话不存在、读取失败都返回 undefined——调用方只当
   * 「这次查不到」，不据此改会话状态。
   */
  sessionWorktree(sessionId: string): Promise<boolean | undefined>;
  /**
   * 批量读会话有没有建过工作树。
   *
   * 只返回本次读到的会话；查不到的不放进结果，不伪造 `false`。失败不抛。
   */
  sessionWorktrees(ids: readonly string[]): Promise<ReadonlyMap<string, boolean>>;
  /**
   * 修改一个**仍然存活**的会话的标题（`sessionTitle.rename`）。
   *
   * 宿主把用户标题作为显式修订写进 `session/title` 事件，并固定它：之后自动
   * 标题不再覆盖。冷会话（没有 live agent）没有可写的 session，方法返回
   * `not-live`；宿主标题服务异常时返回 `failed`，绝不抛出。
   */
  renameSession(sessionId: string, title: string): SessionRenameOutcome;
  /**
   * 归档一个会话（`workspaceRegistry.archiveSession`）。
   *
   * 归档只把会话加进 registry 的全局归档集：Web 侧栏隐藏、聊天不再往它上面
   * 生成，磁盘日志原样保留，可随时取消归档。调用带 `stopActivity`，让宿主先
   * 停掉该会话上仍在跑的工作（否则活跃会话会被宿主以 session-active 拒绝）。
   */
  archiveSession(sessionId: string): Promise<SessionArchiveOutcome>;
  /** 取消归档（幂等：未归档的 id 也按成功处理）。 */
  unarchiveSession(sessionId: string): Promise<SessionArchiveOutcome>;
  /**
   * 当前归档集（registry 里没有归档记录时为空集）。
   *
   * registry 的状态在内存里，同步读取。
   */
  archivedSessionIds(): ReadonlySet<string>;
  /** 当前置顶集（最近置顶在前）；宿主无此能力时为空集 */
  pinnedSessionIds(): ReadonlySet<string>;
  /**
   * 该会话名下仍在跑的后台任务数（宿主 `jobs` 服务）。
   *
   * 只数 `running` / `stopping`：任务结束只有进程内的注册表知道，会话日志里的
   * 登记与结束事件分不出重放时的幽灵任务。未归属的任务不算任何会话的；服务缺失
   * 或读取失败按 0（`/status` 状态行不补后缀，其余字段照常）。
   */
  liveJobCount(sessionId: string): number;
  /**
   * 批量读多个会话名下仍在跑的后台任务数（一次取宿主任务表）。
   *
   * 结果覆盖传入的每个 id，查不到按 0；失败不抛。
   */
  liveJobCounts(ids: readonly string[]): ReadonlyMap<string, number>;
  /**
   * 请求停止该会话名下仍在跑的后台任务（`/stop`）。
   *
   * 只处理 owner 匹配且处于 running / stopping 的任务；宿主 `kill` 是同步
   * first-wins，返回真正受理（requested）的数量。服务缺失或调用失败按 0，
   * 绝不抛出。
   */
  killLiveJobs(sessionId: string): number;
  /**
   * 订阅宿主事件。
   *
   * 根作用域的监听器必须带 `global` 才收得到按 agent 作用域派发的事件，这里统一加，
   * 免得每个调用点各写一遍。只开放插件必须跟着处理的三类事件。
   */
  /** 宿主 agent 被释放（会话结束/卸载） */
  onAgentDisposed(handler: (sessionId: string) => void): void;
  onSessionArchived(handler: (sessionId: string) => void): void;
  /** 会话日志新增事件（出站路由按事件顺序发往 QQ） */
  onSessionEvent(
    handler: (
      sessionId: string,
      event: { type: string; data: Record<string, unknown> },
    ) => void,
  ): void;
  /** 构造一条宿主认的 user 消息（用户消息是标题/轮次的人机触发条件） */
  createUserMessage(text: string): { id: string };
}

export interface HostWorkspacePort {
  /**
   * 将会话挂载到其 cwd 对应的工作区（侧边栏可见性）。
   *
   * 全部 fail-soft：create/attach 失败或宿主接口演进（无 attachSession）→ warn，绝不抛出。
   * 会话已归属某工作区时跳过：归属只认记账，不随 cwd 改变；创建与恢复路径都可安全调用。
   *
   * 不传标题：工作区显示名交给宿主按目录名生成（一般规律，不写死显示名）。
   */
  attachSessionToWorkspace(sessionId: string, cwd: string): Promise<void>;
  /**
   * 宿主的工作区列表（顺序即侧边栏顺序）。
   *
   * 只读快照。`sessionIds` 是该工作区的会话记账。
   */
  workspaceList(): WorkspaceInfo[];
  /** 输入是否以工作区短 id 的形式开头；/new 据此把第一段当工作区目标。 */
  isWorkspaceTarget(raw: string): boolean;
  /** 把用户输入的工作区短 id（可缩写）解析成登记的工作区；只匹配有主目录的工作区。 */
  resolveWorkspaceTarget(raw: string): HostWorkspaceTargetLookup;
  /** 工作区服务；必需，由注入保证存在。 */
  workspaceRegistry(): WorkspaceRegistryLike;
  /**
   * 默认工作区目录：宿主的 `workingDirectory.defaultDirectory`（部署兜底目录，
   * 未配置时是启动目录）。
   *
   * 不看工作区注册表里的标题：默认项目未初始化或被改名时也始终给出可用目录；
   * 都没有时返回 undefined，由调用方兜底。
   */
  defaultWorkspacePath(): string | undefined;
  /**
   * 会话当前生效的工作目录。
   *
   * 优先宿主 `workingDirectory.get(session)`（含运行期 cd 变化），回退会话
   * header 的 `cwd`；都拿不到返回 undefined。
   */
  sessionDirectory(sessionId: string): string | undefined;
  /**
   * 工作树服务（只有 web / Desktop 的 forge 组合包提供）。
   *
   * 每次现读、不缓存：组合包的服务注册顺序不保证在插件 apply 之前。
   */
  worktrees(): WorktreeServiceLike | undefined;
  /**
   * 团队服务（只有挂载了 dsh-agent-team 的组合提供）。
   *
   * 同样每次现读：`/team` 有会话时切换当前会话，`/new --team` 在会话建好后开团队模式。
   */
  agentTeams(): TeamServiceLike | undefined;
  /**
   * 目录所在仓库的 HEAD（当前分支名 + 提交）。
   *
   * 建工作树的基点用它：宿主默认取 repository root 的 HEAD，在树里再开会话会
   * 从主检出而不是当前分支拉出。只跑只读的 git 命令，不套沙箱写策略；服务
   * 缺失、超时、非仓库都返回 undefined，调用方据此判定建树失败（不降级）。
   */
  headOf(directory: string): Promise<RepoHead | undefined>;
}

export interface HostInteractionPort {
  /**
   * 订阅宿主提问 / 审批请求。
   *
   * 适配层负责宿主 waterfall 订阅与请求归一化（命令原文、会话 id）；
   * 功能层只接收中性请求，决定走 QQ 或调用 next 交还宿主。
   */
  onRequests(handlers: HostRequestHandlers): void;
  /** agent-presets 服务（可选）：缺失时 /preset 按未知指令处理，建会话不挂 preset */
  agentPresets(): AgentPresetsLike | undefined;
  /** dsh-settings 服务：写部署默认 preset 的唯一入口 */
  settings(): SettingsLike;
  /** permission-presets 服务：沙箱模式与审批策略的唯一写入口 */
  permissionPresets(): PermissionPresetsLike;
  /** 宿主命令登记簿：/compact 的判定与执行都走它 */
  commands(): CommandsRegistryLike;
  /** 会话 projection 注册表：模型选择、工作树、团队状态都从这里读 */
  sessionProjections(): SessionProjectionsLike;
  /** 跨会话引用服务（可选）：缺时 `@s:id` 原样留在正文里 */
  sessionReferences(): SessionReferencesLike | undefined;
  /** 排队消息改写入口（可选）：只有 web 组合包挂载，缺时 /steer、/unqueue 按未知指令处理 */
  queueMutation(): QueueMutationLike | undefined;
  /** 把一条工具结果交给宿主工具注册表投影成展示视图；服务缺失或不可投影时返回 undefined */
  presentToolResult(sessionId: string, name: string, rawArgs: string, data: unknown): unknown;
  /** 宿主定时任务服务（可选）：缺时 /schedule 按未知指令处理 */
  schedule(): SchedulePort | undefined;
}

export interface HostCapabilityPort {
  /** 探测结果摘要（启动契约检查用） */
  readonly capabilities: string[];
}

export interface HostPort extends ModelPort, HostSessionPort, HostWorkspacePort, HostInteractionPort, HostCapabilityPort {}
/** 工作区快照（供 /sessions 分组展示） */
export interface WorkspaceInfo {
  id: string;
  title: string;
  /** 工作区默认环境的主目录（宿主 environments.mainDirectory） */
  path: string;
  /** 该工作区的会话记账（顺序即侧边栏顺序） */
  sessionIds: readonly string[];
}

/** 把正文里的会话引用换成宿主认的 mention；引用语法、候选与替换规则都归宿主 */
export interface SessionReferencesLike {
  resolve(sessionId: string, text: string): Promise<string>;
}

/** 排队消息改写入口（sessionController.updateQueue） */
export interface QueueMutationLike {
  /** 把一条仍在 next-turn 的消息改成插话；错误码已归一，绝不抛出 */
  steer(sessionId: string, itemId: string): Promise<QueueSteerOutcome>;
  /** 删除一条仍在 next-turn 的消息；错误码已归一，绝不抛出 */
  remove(sessionId: string, itemId: string): Promise<QueueRemoveOutcome>;
}

/** 排队消息改成插话的结果（只暴露命令要区分的三种） */
export type QueueSteerOutcome =
  | { ok: true }
  | { ok: false; reason: 'not-found' | 'steer-unavailable' | 'failed'; message?: string };

/** 删除排队消息的结果：宿主只区分「已不在队列」与其它失败 */
export type QueueRemoveOutcome =
  | { ok: true }
  | { ok: false; reason: 'not-found' | 'failed'; message?: string };

/** 归档 / 取消归档的结果（按 reason 区分原因；message 只带宿主失败原文，最终文案由功能层拼） */
export type SessionArchiveOutcome =
  | { ok: true }
  | {
    ok: false;
    /** not-found = 会话不存在；busy = 有工作未停 */
    reason: 'not-found' | 'busy' | 'failed';
    message?: string;
  };

/** 修改会话标题的结果（按 reason 区分原因；message 为可选补充失败原因） */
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
  /**
   * 最近人类消息时间（Unix epoch ms）：宿主会话摘要的 `updatedAt`，
   * 即 `max(createdAt, 投影 sessionListMetadata 的 lastPromptAt)`；
   * 宿主不提供时回退成 `createdAt`。列表按它倒序排（与 Web 侧栏一致）。
   */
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
  /**
   * 是否还是空白会话（宿主 `sessionListMetadata.blank`：还没有过人类轮次）。
   * Web 侧栏只显示当前打开的那个 blank 会话。
   */
  readonly blank: boolean;
  /**
   * 宿主会话摘要的 `title` 投影缓存值；摘要没带或为 null 时缺省，由 `sessionTitles` 补读日志。
   * 值来自宿主持久化投影缓存：可能落后于日志的最新事件，但宿主保证「旧而不错」。
   */
  readonly title?: string;
  /**
   * 宿主会话摘要的 `worktree` 投影是否非空；摘要没带时缺省，由 `sessionWorktrees` 补读。
   * `false` 也是已知结论（确实没建过树），只有 `undefined` 才需要补查。
   */
  readonly worktree?: boolean;
}

/** 会话 header 的最小结构（只读插件关心的字段；`agentPreset` 在 header 顶层） */
export interface SessionHeaderLike {
  agentPreset?: string;
}

/** 工作区实体最小契约（对齐 dsh-workspace Workspace） */
export interface WorkspaceLike {
  readonly id: string;
  /** 默认环境 id；主目录经 registry.environments.mainDirectory 解析 */
  readonly defaultEnvironmentId: string;
  /** 显示标题（宿主的自动标题 = 目录名） */
  readonly title?: string;
  /** 该工作区的会话记账（顺序即侧边栏顺序） */
  readonly sessionIds?: readonly string[];
  attachSession(sessionId: string): Promise<void>;
}

/** workspaceRegistry 服务最小契约（对齐 dsh-workspace WorkspaceRegistry） */
export interface WorkspaceRegistryLike {
  /** 获取主目录对应的现有工作区；不存在时创建（幂等；路径须已存在且为目录） */
  create(path: string, title?: string): Promise<WorkspaceLike>;
  /** 工作区列表（按侧边栏顺序） */
  list(): readonly WorkspaceLike[];
  /** 工作区环境存储：解析默认环境的主目录 */
  readonly environments: {
    mainDirectory(id: string): string;
  };
  resolveBySession(sessionId: string): WorkspaceLike | undefined;
  readonly archivedSessionIds: readonly string[];
  /** registry 全局置顶集（最近置顶在前） */
  readonly pinnedSessionIds: readonly string[];
  /** 归档一个会话；`stopActivity` 为真时先让 providers 停掉该会话的工作 */
  archiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>;
  /** 取消归档（幂等） */
  unarchiveSession(sessionId: string): Promise<void>;
}

/** 目录所在仓库的 HEAD（分支可能没有：detached HEAD） */
export interface RepoHead {
  readonly commit: string;
  readonly branch?: string;
}

/** 宿主建出来的检出（对齐 dsh-experimental-worktree 的 CreatedWorktree） */
export interface CreatedWorktreeLike {
  readonly path: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly repositoryRoot: string;
}

/**
 * worktrees 服务最小契约（对齐 dsh-experimental-worktree WorktreeService）。
 *
 * 只有 web / Desktop 的 forge 组合包提供；插件只用 create 与 restore，删除归
 * 宿主的归档清理（服务没有公共 remove）。
 */
export interface WorktreeServiceLike {
  create(
    sessionId: string,
    request?: { name?: string; from?: string },
    signal?: AbortSignal,
    onPhase?: (phase: 'prepare' | 'checkout') => void,
  ): Promise<CreatedWorktreeLike>;
  restore(
    sessionId: string,
    request: CreatedWorktreeLike,
    signal?: AbortSignal,
  ): Promise<{ path: string; branchRecreated: boolean }>;
}

/**
 * agentTeams 服务最小契约（对齐 dsh-agent-team TeamService）。
 *
 * 只用 setEnabled：切换根会话的团队模式并落进会话日志。缺服务时 `/team`
 * 按未知指令、`/new --team` 按未知参数处理；`/status` 的团队行走日志投影、不受影响。
 */
export interface TeamServiceLike {
  setEnabled(sessionId: string, enabled: boolean, signal?: AbortSignal): Promise<void>;
}
/**
 * ctx.sessionProjections 的最小契约。
 *
 * 投影经宿主已注册的可见视图读取；适配层还原 QQ 需要的日志状态形状。
 */
export interface SessionProjectionsLike {
  projection(sessionId: string, key: string): unknown;
}

export interface CommandsRegistryLike {
  find(sessionId: string, name: string): unknown;
  execute(
    sessionId: string,
    line: string,
    attachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<{ result: { kind: 'success' | 'error'; text?: string } } | undefined>;
}

export type HostSelection = ModelSelection;
