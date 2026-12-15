/**
 * 宿主端口 — 功能层对宿主能力的全部需求。
 *
 * 功能层只认这里的中性类型；宿主层负责把 SDK 对象、事件与错误翻译成这些形状，
 * 这样功能层可以脱离具体 agent 运行时迁移。
 */
import type { EffortOption } from './shared/effort.ts';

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
  /** 列出所有可用 preset（isDefault 标记部署默认值） */
  list(): Promise<Array<{ id: string; name?: string; description?: string; broken?: string; isDefault?: boolean }>>;
}

/** dsh-settings 服务接口（写 profile 配置的唯一入口） */
export interface SettingsLike {
  /** 合并写入某个插件条目的 volatile 字段（expectedRevision 省略时不做冲突检查） */
  update(ns: string, patch: Record<string, unknown>, expectedRevision?: number): Promise<void>;
  /** 读出各命名空间的生效值（只读；宿主 ui-conversation 的 busyEnter 从这里取） */
  describe(): readonly SettingsDescriptorLike[];
}

/** 一个已注册设置命名空间的生效值（只取读 busyEnter 需要的字段） */
export interface SettingsDescriptorLike {
  readonly ns: string;
  readonly value?: Record<string, unknown>;
}

/**
 * permission-presets 服务接口（可选，部署中可能没有）
 *
 * 它是「一个预设 = 沙箱模式 + 审批策略」的执行入口；`names` 里除配置表之外，
 * 实验 Auto 审查集成在线时还会多一个 `auto`（选择它要求集成仍在准入期）。
 */
export interface PermissionPresetsLike {
  /** 可切换的预设名（配置表顺序 + 在线的 auto） */
  readonly names: readonly string[];
  /** 未来会话的默认预设（会话还没起来时按它展示当前值） */
  readonly defaultPreset: string;
  /** 某会话当前生效的预设 */
  current(session: unknown): string;
  /** 切换某会话的沙箱模式与审批策略（未知名字抛错） */
  set(session: unknown, name: string): void;
  /** 单条预设的展示信息（可选，缺失时按 id 展示） */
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

/** `ctx.sessionReferenceResolver` 的最小契约（可选服务）：只用「列候选 + 拿 mention」 */
export interface SessionReferenceResolverLike {
  remoteExportCandidates(
    agent: unknown,
    query: string,
    signal: AbortSignal,
  ): Promise<readonly SessionMentionCandidate[]>;
}
/** 会话日志的一条事件（/pull 只读这几个字段） */
export interface HostSessionEvent {
  seq: number;
  type: string;
  data?: unknown;
}

/** 宿主问答题投影里仍在等的一项 */
export interface HostPendingQuestion {
  callId: string;
  questions: readonly unknown[];
}

export interface HostPort {
  /** 会话事件读取（宿主 snapshotEvents） */
  sessionEvents(session: { snapshotEvents: () => readonly unknown[] }): readonly unknown[];
  /**
   * 读一条会话的完整日志（克隆、经回放校验；不 attach、不 resume、不争写所有权）。
   *
   * 会话不存在、服务缺失或回放校验失败都返回 undefined：调用方只把它当
   * 「这次读不到」，不据此重建会话。
   */
  sessionLog(sessionId: string): Promise<readonly HostSessionEvent[] | undefined>;
  /**
   * 宿主问答题投影里仍在等的问题（只读一次切面，不缓存）。
   *
   * 只对 live 会话有意义：冷会话的请求早已随进程消失。缺投影服务或读取
   * 失败返回 undefined，由调用方按「没有待答」处理。
   */
  pendingQuestions(sessionId: string): Promise<readonly HostPendingQuestion[] | undefined>;
  /** 会话 header 读取（取 agentPreset 等）；会话不存在、服务缺失或读取失败返回 undefined */
  sessionHeader(sessionId: string): Promise<SessionHeaderLike | undefined>;
  /**
   * 会话是否存在于持久化层。
   *
   * 后端故障时抛错（求证失败 ≠ 不存在）：那正是重建已存在会话、撞出重复 id 的根因。
   */
  sessionExists(sessionId: string): Promise<boolean>;
  /**
   * 将会话挂载到其 cwd 对应的工作区（侧边栏可见性）。
   *
   * 全部 fail-soft：create/attach 失败或宿主接口演进（无 attachSession）→ warn，绝不抛出。
   * `attachSession` 幂等，创建与恢复路径都可安全调用；升级后老会话自动补挂。
   *
   * 不传标题：工作区显示名交给宿主按目录名生成（一般规律，不写死显示名）。
   */
  attachSessionToWorkspace(sessionId: string, cwd: string): Promise<void>;
  /**
   * 列出宿主持久化的全部会话；`updatedAt` / `blank` 取自
   * `sessionController.list()`（Web 侧栏同一份摘要）。
   * 后端故障时抛错，由调用方决定如何降级展示。
   *
   * 注意：宿主列表**不过滤归档、不按 Web 的可见性裁剪**（live / cwd / blank
   * 的取舍由调用方决定），调用方要自己按 {@link archivedSessionIds} 区分。
   */
  listSessions(): Promise<HostSessionInfo[]>;
  /**
   * 批量读取会话标题（日志里的 `session/title` 最新值）。
   *
   * 标题是展示性数据：任何失败都按会话隔离并返回已有结果，绝不抛错。
   */
  sessionTitles(ids: readonly string[]): Promise<Map<string, string>>;
  /**
   * 会话有没有建过工作树（日志里 worktree 投影的 created 非空）。
   *
   * 经 `sessionQuery.inspectSession` 读取，冷会话也能答且不 attach。投影服务或
   * inspectSession 缺失、会话不存在、读取失败都返回 undefined——调用方只当
   * 「这次查不到」，不据此改会话状态。
   */
  sessionWorktree(sessionId: string): Promise<boolean | undefined>;
  /**
   * 修改一个**仍然存活**的会话的标题（`sessionTitle.rename`）。
   *
   * 宿主把用户标题作为显式修订写进 `session/title` 事件，并固定它：之后自动
   * 标题不再覆盖。冷会话（没有 live agent）没有可写的 session，方法返回
   * `not-live`；宿主标题服务异常时返回 `failed`，绝不抛出。
   */
  renameSession(session: unknown, title: string): SessionRenameOutcome;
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
   * 宿主的工作区列表（顺序即侧边栏顺序）。
   *
   * 只读快照；部署里没有 workspaceRegistry 时返回空数组。`sessionIds` 是该
   * 工作区的会话记账。
   */
  workspaceList(): WorkspaceInfo[];
  /**
   * 部署里是否有 workspaceRegistry。
   *
   * 没有这个服务时列表仍按目录路径分组，但没有工作区名、没有置顶 / 归档，
   * 归档子命令按未知子命令处理，也不能按名字新建会话。
   */
  supportsWorkspaceRegistry(): boolean;
  /**
   * 默认工作区目录：宿主的「默认项目」（首次使用时建在 Documents 下，
   * 自动标题为 `default-workspace`）。
   *
   * 找不到默认工作区（未初始化/被改名）时回退到 `workingDirectory.defaultDirectory`
   * （dsh 启动目录）；都没有时返回 undefined，由调用方兜底。
   */
  defaultWorkspacePath(): string | undefined;
  /**
   * 会话当前生效的工作目录。
   *
   * 优先宿主 `workingDirectory.get(session)`（含运行期 cd 变化），回退会话
   * header 的 `cwd`；都拿不到返回 undefined。
   */
  sessionDirectory(session: unknown): string | undefined;
  /**
   * 该会话名下仍在跑的后台任务数（宿主 `jobs` 服务）。
   *
   * 只数 `running` / `stopping`：任务结束只有进程内的注册表知道，会话日志里的
   * 登记与结束事件分不出重放时的幽灵任务。未归属的任务不算任何会话的；服务缺失
   * 或读取失败按 0（`/status` 状态行不补后缀，其余字段照常）。
   */
  liveJobCount(sessionId: string): number;
  /**
   * 请求停止该会话名下仍在跑的后台任务（`/stop`）。
   *
   * 只处理 owner 匹配且处于 running / stopping 的任务；宿主 `kill` 是同步
   * first-wins，返回真正受理（requested）的数量。服务缺失或调用失败按 0，
   * 绝不抛出。
   */
  killLiveJobs(sessionId: string): number;
  /**
   * 工作树服务（只有 web / Desktop 的 forge 组合包提供）。
   *
   * 每次现读、不缓存：组合包的服务注册顺序不保证在插件 apply 之前。
   */
  worktrees(): WorktreeServiceLike | undefined;
  /**
   * 团队服务（只有挂载了 dsh-agent-team 的组合提供）。
   *
   * 同样每次现读：`/new --team` 在会话建好后调它开团队模式。
   */
  agentTeams(): TeamServiceLike | undefined;
  /**
   * 订阅宿主事件。
   *
   * 根作用域的监听器必须带 `global` 才收得到按 agent 作用域派发的事件，这里统一加，
   * 免得每个调用点各写一遍。只开放插件必须跟着处理的三类事件。
   */
  /** 宿主 agent 被释放（会话结束/卸载） */
  onAgentDisposed(handler: (payload: unknown) => void): void;
  /** 会话被宿主归档 */
  onSessionArchived(handler: (payload: unknown) => void): void;
  /** 会话日志新增事件（出站路由按事件顺序发往 QQ） */
  onSessionEvent(
    handler: (
      session: { header: { id: string } },
      event: { type: string; data: Record<string, unknown> },
    ) => void,
  ): void;
  /** 构造一条宿主认的 user 消息（用户消息是标题/轮次的人机触发条件） */
  createUserMessage(text: string): { id: string };
  /** agent-presets 服务（可选）：部署里没有 preset 注册表时整条 /preset 关闭 */
  agentPresets(): AgentPresetsLike | undefined;
  /** dsh-settings 服务：写部署默认 preset 的唯一入口 */
  settings(): SettingsLike;
  /** permission-presets 服务：沙箱模式与审批策略的唯一写入口 */
  permissionPresets(): PermissionPresetsLike;
  /** 宿主命令登记簿：/compact 的判定与执行都走它 */
  commands(): CommandsRegistryLike;
  /** 会话 projection 注册表：模型选择、工作树、团队状态都从这里读 */
  sessionProjections(): SessionProjectionsLike;
  /** 部署默认的模型选择 */
  agentDefaultModel(): AgentDefaultModelLike;
  /** llm 服务：provider / model 目录与思考强度元数据 */
  llm(): LlmServiceLike;
  /** 部署是否有跨会话引用（可选）：缺时 `@session:#id` 原样留在正文里 */
  supportsSessionReferences(): boolean;
  /**
   * 把正文里的通用会话引用（短 id / 完整 id）换成宿主认的 mention。
   *
   * 只转换，不判定：能不能引用、能引几个由宿主的候选表决定；解析不到、服务缺失
   * 或解析失败都原样返回，绝不拦消息。
   */
  translateSessionReferences(agent: unknown, text: string): Promise<string>;
  /**
   * 目录所在仓库的 HEAD（当前分支名 + 提交）。
   *
   * 建工作树的基点用它：宿主默认取 repository root 的 HEAD，在树里再开会话会
   * 从主检出而不是当前分支拉出。只跑只读的 git 命令，不套沙箱写策略；服务
   * 缺失、超时、非仓库都返回 undefined，调用方据此判定建树失败（不降级）。
   */
  headOf(directory: string): Promise<RepoHead | undefined>;
  /**
   * 部署里是否有可用的排队消息改写入口（sessionController.updateQueue）。
   *
   * 只有 web 组合包挂载该服务；缺失时 /steer、/unqueue 按未知指令处理，
   * 排队回执不带插话与取消链接。
   */
  supportsQueueMutation(): boolean;
  /** 把一条仍在 next-turn 的消息改成插话；错误码已归一，绝不抛出 */
  steerQueuedMessage(sessionId: string, itemId: string): Promise<QueueSteerOutcome>;
  /** 删除一条仍在 next-turn 的消息；错误码已归一，绝不抛出 */
  removeQueuedMessage(sessionId: string, itemId: string): Promise<QueueRemoveOutcome>;
  /** 把一条工具结果交给宿主工具注册表投影成展示视图；服务缺失或不可投影时返回 undefined */
  presentToolResult(agent: unknown, name: string, rawArgs: string, data: unknown): unknown;
  /** 探测结果摘要（启动契约检查用） */
  readonly capabilities: string[];
}
/** 工作区快照（供 /sessions 分组展示） */
export interface WorkspaceInfo {
  id: string;
  title: string;
  path: string;
  /** 该工作区的会话记账（顺序即侧边栏顺序） */
  sessionIds: readonly string[];
}

/** 排队消息改成插话的结果（只暴露命令层要区分的三种） */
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
  /** 会话 id */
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
}

/** 会话 header 的最小结构（只读插件关心的字段；`agentPreset` 在 header 顶层） */
export interface SessionHeaderLike {
  agentPreset?: string;
}

/** 工作区实体最小契约（对齐 dsh-workspace Workspace） */
export interface WorkspaceLike {
  /** 稳定记录 id（uuid） */
  readonly id?: string;
  readonly path?: string;
  /** 显示标题（宿主的自动标题 = 目录名） */
  readonly title?: string;
  /** 该工作区的会话记账（顺序即侧边栏顺序） */
  readonly sessionIds?: readonly string[];
  attachSession(sessionId: string): Promise<void>;
}

/** workspaceRegistry 服务最小契约（对齐 dsh-workspace WorkspaceRegistry） */
export interface WorkspaceRegistryLike {
  /** 获取目录对应的现有工作区；不存在时创建（幂等；路径须已存在且为目录） */
  create(path: string, title?: string): Promise<WorkspaceLike>;
  /** 工作区列表（按侧边栏顺序） */
  list(): readonly WorkspaceLike[];
  /** registry 全局归档集（只读） */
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
    agent: unknown,
    request?: { name?: string; from?: string },
    signal?: AbortSignal,
    onPhase?: (phase: 'prepare' | 'checkout') => void,
  ): Promise<CreatedWorktreeLike>;
  restore(
    agent: unknown,
    request: CreatedWorktreeLike,
    signal?: AbortSignal,
  ): Promise<{ path: string; branchRecreated: boolean }>;
}

/**
 * agentTeams 服务最小契约（对齐 dsh-agent-team TeamService）。
 *
 * 只用 setEnabled：让根会话的团队模式落进会话日志。缺服务时 `/new --team`
 * 按未知参数处理，`/status` 的团队行走日志投影、不受影响。
 */
export interface TeamServiceLike {
  setEnabled(agent: unknown, enabled: boolean, signal?: AbortSignal): Promise<void>;
}
/**
 * ctx.sessionProjections 的最小契约。
 *
 * 同一个服务有两副读法：`snapshot` 一次取多个键的值（问答题投影），`stateOf` 取
 * 单个键（模型选择、工作树、团队状态）。两者都从这里出，不各留一份类型。
 */
export interface SessionProjectionsLike {
  snapshot(session: unknown, keys?: readonly string[]): {
    values?: Record<string, unknown>;
  } | undefined;
  stateOf(session: unknown, key: string): unknown;
}

/** ctx.commands 的最小契约（/compact 的判定与执行都走它） */
export interface CommandsRegistryLike {
  find(agent: unknown, name: string): unknown;
  execute(
    agent: unknown,
    line: string,
    attachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<{ result: { kind: 'success' | 'error'; text?: string } } | undefined>;
}

/** 会话在一次请求 / 选择里用的模型与思考强度 */
export interface HostSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

/** ctx.agentDefaultModel 的最小契约 */
export interface AgentDefaultModelLike {
  currentSelection(): HostSelection;
  /** 写部署默认选择（没有活跃会话时 /model、/reasoning 用它） */
  saveSelection(selection: HostSelection): Promise<void>;
}

/** ctx.llm 的最小契约（listProviders 同步，listModels / resolveModelInfo 异步） */
export interface LlmServiceLike {
  listProviders(): readonly { id: string; name: string }[];
  listModels(providerId: string): Promise<readonly { id: string; name?: string }[]>;
  /**
   * 精确模型元数据（catalog 只是 advisory）。
   *
   * 思考强度只在 `reasoning` 段里，`listModels` 拿不到；宿主没挂 llm 服务或
   * 该 provider 不提供元数据时为 undefined——此时按「不支持思考强度」处理。
   */
  resolveModelInfo?(providerId: string, model: string, signal?: AbortSignal): Promise<{
    reasoning?: { efforts?: readonly EffortOption[]; defaultEffort?: string };
  }>;
}

