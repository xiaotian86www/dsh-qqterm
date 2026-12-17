/**
 * 会话管理层类型定义
 */
import type { EffortOption } from '../shared/effort.ts';
import type { ModelRoute } from '../model-port.ts';
import type { WorktreeReceiptFacts } from './worktree.ts';

export type { EffortOption } from '../shared/effort.ts';
export type {
  AgentPresetsLike,
  PermissionPresetsLike,
  SettingsDescriptorLike,
  SettingsLike,
} from '../host-port.ts';

/** create / resume 传给宿主的 agentOptions（宿主 AgentOptions 的子集） */
export interface AgentOptionsLike {
  provider?: string;
  model?: string;
  /** 思考强度档位（宿主直接放进请求配置，缺省用 provider 默认值） */
  reasoningEffort?: string;
}

/** AgentSetup hook 类型 */
export type AgentSetup = (agentCtx: unknown) => Promise<void> | void;

/**
 * dsh 事件上的 usage（真实形状）
 *
 * 取自 session.v4 日志的 assistant/message 事件：
 *   data.usage = { inputTokens, outputTokens, totalTokens, cacheReadTokens }
 * totalTokens 是上下文总量，不等于 input + output，展示时不要拿它当合计。
 */
export interface SessionUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}

/** dsh SessionEvent 简化类型（用于统计 token 用量 / 导出） */
export interface SessionEventLike {
  type: string;
  seq?: number;
  /** Unix epoch 毫秒（进度展示用；可能缺省） */
  time?: number;
  /** 事件载荷（usage / message 等真实字段都在这里） */
  data?: {
    usage?: SessionUsageLike;
    message?: {
      content?: Array<{ type: string; text?: string }>;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  message?: {
    content?: Array<{ type: string; text?: string }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** dsh Agent 简化接口 */
export interface DshAgent {
  readonly id: string;
  readonly ctx: unknown;
  /** 当前生命周期状态（用于判断是否正在生成） */
  readonly status: 'idle' | 'running';
  /** 底层 session（snapshotEvents 用于统计/导出；requestHeader 读实际路由） */
  readonly session: {
    readonly id: string;
    /** 会话头：只读列子会话祖先所需的派生关系，不拿它做状态判定 */
    readonly header?: {
      readonly id?: string;
      readonly cwd?: string;
      readonly parentSession?: string;
      readonly origin?: string;
    };
    snapshotEvents(): readonly SessionEventLike[];
    /** 最近一次请求头：读会话实际的 provider/model/思考强度 */
    requestHeader?(): RequestHeaderLike | undefined;
  };
  cancel(cause: { kind: string }): void;
  followup(message: unknown): void;
  /** 插话：把消息交给最近一步消费（不中止当前轮） */
  steer(message: unknown): void;
  /** 宿主 inbox：排队项与下一步项，插话前用它判消息是否还在队列 */
  readonly inbox: {
    readonly nextTurn: readonly { id: string }[];
    readonly nextStep: readonly { id: string }[];
  };
  whenIdle(): Promise<void>;
  /**
   * 选择模型 / 思考强度（宿主 dsh-agent 的 `agent.model`）
   *
   * `select()` 往会话里 append 一条 `model/selection`，下一步生效；Web 端切模型
   * 落的也是这条事件。校验与部署默认值由调用方自己负责。
   */
  model: {
    select(selection: { provider: string; model: string; reasoningEffort?: string }): void;
  };
}

/** 宿主斜杠命令的执行结果：只给 kind + 文本，原样带回，不做映射 */
export type HostCommandRun =
  /** 登记簿里没有这条命令（当前 preset / 组合包没装它） */
  | { kind: 'unsupported' }
  /** 宿主执行完，成败与文本都由宿主决定 */
  | { kind: 'success'; text?: string }
  | { kind: 'error'; text?: string }
  /** 宿主抛错：只把 message 包出来，插件不判断语义 */
  | { kind: 'threw'; message: string };

/** preset 切换结果 */
export interface PresetSwitchOutcome {
  ok: boolean;
  /** unavailable = 部署里没有 agent-preset-registry，任何 preset 都切不了 */
  reason?: 'unknown-preset' | 'broken' | 'failed' | 'unavailable' | 'session-immutable';
  presetId?: string;
  /** true = 当前和默认都已等于目标，未写入 */
  unchanged?: boolean;
  /** true = 这一轮写了部署默认值 */
  defaultChanged?: boolean;
  /** 显式 --default 时写默认值失败的原因（当前值不回滚） */
  defaultError?: string;
  message?: string;
}

/** 模型切换结果 */
export interface ModelSwitchOutcome {
  provider: string;
  model: string;
  /** true = 当前值已是目标，未写当前会话选择 */
  unchanged?: boolean;
  /** unknown-model = 宿主的模型目录里没有这个路由；failed = 宿主写选择抛错 */
  reason?: 'unknown-model' | 'failed';
  /** true = 这一轮写了部署默认值 */
  defaultChanged?: boolean;
  /** 显式 --default 时写默认值失败的原因（当前值不回滚） */
  defaultError?: string;
  /** 换模型后原思考强度不被支持，已丢弃 */
  effortReset?: boolean;
  /** 切换后的模型视图（当前/默认），供命令直接渲染回执 */
  view?: ModelSettingsView;
  message?: string;
}

/** 宿主请求头的精简视图（读会话实际用的选择） */
export interface RequestHeaderLike {
  config?: {
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    [key: string]: unknown;
  };
  /** 哪些控制项是 adapter 默认值（不是用户选择） */
  adapterDefaults?: {
    reasoningEffort?: boolean;
    [key: string]: unknown;
  };
}

/** 思考强度视图（/reasoning、/model、/status 共用；来源是宿主的 modelSelection 状态） */
export interface EffortView {
  /** 模型支持的档位；undefined = 当前模型不支持思考强度（或宿主没给元数据） */
  options?: EffortOption[];
  /** 当前生效档位（会话选择合法时是它，否则模型默认值） */
  current?: EffortOption;
  /** true = 显示的是模型默认值（会话与部署都没有显式设置） */
  defaulted: boolean;
}

/** 思考强度切换结果 */
export interface EffortSwitchOutcome {
  ok: boolean;
  reason?: 'unsupported' | 'unknown-effort' | 'failed' | 'default-unsupported';
  /** 切换后生效的档位 id（恢复默认时为模型解析出的默认值） */
  effort?: string;
  /** true = 当前值已是目标，未改动当前会话 */
  unchanged?: boolean;
  /** true = 这一轮写了部署默认值 */
  defaultChanged?: boolean;
  /** 显式 --default 时写默认值失败的原因（当前值不回滚） */
  defaultError?: string;
  /** reason=unknown-effort 时或成功切换后的可选项 */
  options?: EffortOption[];
  /** 切换后的强度视图（当前/默认），供命令直接渲染回执 */
  view?: EffortSettingsView;
  message?: string;
}

export interface DshAgentHandle {
  agent: DshAgent;
  dispose(): Promise<void>;
}

export interface DshAgentRegistry {
  /** 获取进程内已存活的 agent */
  get(sessionId: string): DshAgent | undefined;
  /** 全部进程内存活 agent，按注册顺序 */
  list(): readonly DshAgent[];
  /** 从持久化存储恢复 session */
  resume(options: {
    resumeSessionId: string;
    agentOptions?: AgentOptionsLike;
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
  /** 创建全新 session */
  create(options: {
    sessionId: string;
    meta?: { cwd?: string; isSeeded?: boolean; parentSession?: string; agentPreset?: string };
    seed?: readonly unknown[];
    /** 继承前缀长度（seeded fork 用，对齐宿官方 commands.fork） */
    inheritedEventCount?: number;
    agentOptions?: AgentOptionsLike;
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
}

/** 可用 preset 条目（/preset 命令展示用） */
export interface PresetEntry {
  id: string;
  name?: string;
  description?: string;
  /** 是不是当前部署默认值（新建会话会用它） */
  isDefault?: boolean;
}

/** 权限预设条目（/permission 展示用） */
export interface PermissionPresetEntry {
  id: string;
  name?: string;
  description?: string;
}

/** 模型当前/默认两行视图 */
export interface ModelSettingsView {
  hasSession: boolean;
  current: ModelRoute;
  default: ModelRoute;
}

/** 思考强度当前/默认两行视图 */
export interface EffortSettingsView {
  hasSession: boolean;
  options?: EffortOption[];
  current?: EffortOption;
  currentDefaulted: boolean;
  default?: EffortOption;
  defaultDefaulted: boolean;
}

/** preset 当前/默认两行视图 */
export interface PresetSettingsView {
  hasSession: boolean;
  current?: string;
  default?: string;
}

/** 权限预设当前/默认两行视图 */
export interface PermissionSettingsView {
  hasSession: boolean;
  current?: string;
  /** 无会话时已经按过 auto，下一条消息建的会话会用它 */
  pendingAuto: boolean;
  default?: string;
}

/** 当前/默认写入选项：writeDefault 对应命令上的 --default */
export interface SettingWriteOptions {
  writeDefault?: boolean;
}

/** 权限预设切换结果 */
export interface PermissionSwitchOutcome {
  ok: boolean;
  reason?: 'unknown-preset' | 'failed' | 'not-defaultable';
  preset?: string;
  /** true = 当前预设已是目标，未写当前会话 */
  unchanged?: boolean;
  /** true = 会话级预设（auto）：只作用于一个会话，不改部署默认 */
  sessionOnly?: boolean;
  /** true = 这一轮写了部署默认值 */
  defaultChanged?: boolean;
  /** 显式 --default 时写默认值失败的原因（当前值不回滚） */
  defaultError?: string;
  /** 切换后的权限视图（当前/默认），供命令直接渲染回执 */
  view?: PermissionSettingsView;
  message?: string;
}

/** preset 组合结果 */
export interface PresetComposition {
  agentPreset?: string;
  setup?: AgentSetup;
}

/**
 * 单个已获取会话记录。
 *
 * `handle` 只在 create/resume 时存在：`agents.get()` 借来的 live agent 没有
 * dispose capability，只能 cancel，插件卸载时丢引用即可。
 */
export interface SessionRecord {
  sessionKey: string;
  sessionId: string;
  agent: DshAgent;
  handle?: DshAgentHandle;
  agentPreset?: string;
  /**
   * 最近一条用户消息的原文（agent 实际看到的 body）。
   *
   * 供 `/retry` 与失败卡片的「重发」用：宿主没有重跑已结束一轮的 API，
   * 重发只能靠这段原文再开一轮。
   */
  lastPrompt?: string;
}

/** 解析后的会话目标（标题按需另补） */
export interface SessionTargetRef {
  sessionId: string;
  title?: string;
}

/** 按输入解析会话目标的结果 */
export type SessionTargetResolution =
  | { ok: true; target: SessionTargetRef }
  | { ok: false; error: string };

/** 解析并接回会话（不切当前指针）的结果 */
export type SessionTargetOpenOutcome =
  | { ok: true; target: SessionTargetRef; record: SessionRecord }
  | { ok: false; stage: 'resolve'; error: string }
  | {
      ok: false;
      stage: 'open';
      target: SessionTargetRef;
      reason: 'not-found' | 'locked' | 'archived' | 'failed';
      message?: string;
    };

/** 新建会话时才产生、由调用方随本次回执发一次的事实 */
export interface SessionCreationFacts {
  worktreeReceipt?: WorktreeReceiptFacts;
  teamError?: string;
  settingWarning?: string;
}

/** 获取 / 恢复 / 创建当前会话的结果：记录本身不携带一次性回执 */
export interface SessionOpenResult extends SessionCreationFacts {
  record: SessionRecord;
}

/** `/new` 路径的完整回执事实 */
export interface SessionPromptOutcome extends SessionCreationFacts {
  sessionId: string;
  promptError?: string;
  /** 解析/确认后的工作区（无参数且不建树时省略） */
  workspace?: ChangeWorkspaceOutcome;
}

/** `/new` 前台受理结果：解析目标、建树预检、清指针/写落点、旗标都在 manager 内完成 */
export type BeginNewSessionOutcome =
  | { ok: true; workspace?: ChangeWorkspaceOutcome }
  | { ok: false; workspace: ChangeWorkspaceOutcome };

/** `/new --background` 受理结果：失败给中性原因，成功同 prompt 结果 */
export type BackgroundSessionOutcome =
  | { ok: false; reason: 'no-workspace' }
  | { ok: false; reason: 'workspace'; workspace: ChangeWorkspaceOutcome }
  | (SessionPromptOutcome & { ok?: never });

/** 会话所在的工作树（/status 用；只有会话日志里有建树记录的会话才有） */
export interface WorktreeInfo {
  branch: string;
  baseCommit: string;
  path: string;
}

/** 会话状态信息（/status 用） */
export interface SessionStatus {
  active: boolean;
  sessionId?: string;
  provider?: string;
  model?: string;
  preset?: string;
  messageCount?: number;
}

/** token 用量统计（/cost 用） */
export interface TokenUsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * 上下文占用（/cost 用）
 *
 * used 取自最后一条 assistant/message 的 data.usage.totalTokens（= 该轮请求的上下文大小）；
 * window 取自最后一条 request/context 的 data.contextWindow。
 */
export interface SessionContextUsage {
  used?: number;
  window?: number;
  provider?: string;
  model?: string;
}

/**
 * 生成中的现场（/status 用）
 *
 * 全部从本轮事件推导：turn/start 给起点，step/start 给步骤，tool/call 与
 * tool/result 配对判断工具是否仍在执行，llm/retry 表示模型请求正在退避重试。
 */
export interface SessionTurnProgress {
  /** 本轮已持续毫秒 */
  elapsedMs: number;
  /** 当前步骤号（宿主从 1 开始） */
  step?: number;
  /** 正在等待：工具执行 / 模型响应 */
  waiting: 'tool' | 'model';
  /** 当前阶段开始的 Unix 毫秒时间戳 */
  waitingSince: number;
  /** 正在执行的工具名（waiting 为 tool 时） */
  toolName?: string;
  /** 模型请求的重试退避 */
  retry?: {
    /** 第几次重试（从 1 开始） */
    attempt: number;
    /** 宿主计划等待的毫秒数 */
    delayMs: number;
    /** 重试事件发生的时间 */
    since: number;
  };
}



/**
 * 会话列表条目（/sessions 用）
 *
 * 来源是宿主 `sessionQuery.listSessions()` / `sessionPersistence.list()`，
 * 按 agent 工作目录过滤后与 Web 侧栏看到的会话一致。
 */
export interface WorkspaceSession {
  /** 会话 id（session-<uuid>） */
  id: string;
  /** 日志里的最新标题（可能取不到） */
  title?: string;
  /** 创建时间（Unix epoch ms） */
  createdAt: number;
  /**
   * 最近人类消息时间（Unix epoch ms）：宿主会话摘要的 `updatedAt`，
   * 列表按它倒序排、行里也显示它（跟 Web 侧栏的活跃时间同源）。
   */
  updatedAt: number;
  /** 是否为本 chat 当前绑定的会话 */
  current: boolean;
  /** 是否正被进程内 agent 占用 */
  live: boolean;
  /** 已获取且 agent 正在生成 */
  running: boolean;
  /**
   * 已获取会话名下仍在跑（running / stopping）的后台任务数。
   *
   * 未获取、没有 jobs 服务或读取失败按 0；只有进程内 tasks 注册表知道任务是否
   * 结束，列表不拿会话日志重放猜。
   */
  liveJobs: number;
  /**
   * 仍在生成的子会话数（含隔代）；生成状态按宿主 agent 注册表现查。
   *
   * 子会话不在 QQ 的已获取集合里，父会话的等待状态由这一位说明。
   */
  runningChildren: number;
  /** 是否带继承前缀（宿主 seeded fork 产生的会话） */
  isSeeded: boolean;
  /** 是否在宿主的归档集里（归档 = 从列表/侧栏隐藏，日志仍在，可取消归档） */
  archived: boolean;
  /**
   * 是否建过工作树（宿主 worktree 投影非空）。
   *
   * `undefined` = 还没查或查不到（无投影 / 读取失败）；列表只为当前页补全，
   * 渲染层只认 `true` 标图标，不把「查不到」说成「没有」。
   */
  worktree?: boolean;
  /** 所属工作区标题（归档页用来区分同名会话） */
  workspace?: string;
}

/** 停止一个会话的生成与后台任务的结果（/stop） */
export interface StopActivityOutcome {
  /** 是否中止了正在生成的轮次 */
  cancelled: boolean;
  /** 已请求停止的后台任务数（宿主真正受理的数量） */
  jobs: number;
}

/** 停止全部已获取会话的生成与后台任务的结果（/stop all） */
export interface StopAllActivityOutcome {
  /** 被中止生成的会话 id */
  cancelled: string[];
  /** 已请求停止的后台任务总数 */
  jobs: number;
}

/** 仍在跑的已获取会话（重载前闸门用） */
export interface BusySession {
  sessionId: string;
  /** agent 是否正在生成 */
  running: boolean;
  /** 名下仍在跑（running / stopping）的后台任务数 */
  liveJobs: number;
}

/** 切换会话结果 */
export interface SwitchSessionOutcome {
  ok: boolean;
  reason?: 'same' | 'not-found' | 'locked' | 'archived' | 'failed';
  message?: string;
  /** 目标会话原先已归档，本次恢复时顺带取消了归档 */
  unarchived?: boolean;
}

/**
 * 启动时恢复上次会话的结果。
 *
 * - none：没有待恢复的会话（从未聊过、指针指向的会话已不在盘上、或没有可用的回复目标）；
 * - ok：已接回，record 与指针一致；
 * - failed：盘上还在但这次没接回来（另一个客户端占着写句柄 / 宿主报错）。
 *   not-found 一律归入 none：那只说明会话已不存在，没有可重试的东西。
 */
export type RestoreOutcome =
  | { kind: 'none' }
  | { kind: 'ok'; sessionId: string }
  | {
    kind: 'failed';
    sessionId: string;
    /** 另一个进程/客户端持有写句柄，等它释放后可以重试 */
    locked?: boolean;
    message?: string;
  };

/** 一条 prompt 的落点：新开一轮 / 排队等本轮结束 / 插话到下一步 */
export type PromptPlacement = 'started' | 'queued' | 'steered';

/** 交给宿主后的回执依据：消息 id 用于精确插话，落点用于回执 */
export interface PromptSubmission {
  messageId: string;
  placement: PromptPlacement;
}

/**
 * 向指定会话发 prompt / 回答的结果。
 *
 * - sent：目标空闲，作为普通 prompt 开了一轮；
 * - queued：目标正在生成，prompt 排在 next-turn 队列；
 * - steered：目标正在生成，prompt 插到下一步；
 * - answered：目标在等答案，文本已作为答案提交；
 * - answer-mode：目标在等答案，已进入「下一条消息作为回答」模式；
 * - not-found：盘上没有这个会话；
 * - locked：会话被别的客户端占着写句柄，稍后能再试；
 * - archived：会话已归档（不替人取消归档）；
 * - empty：没有待答问题，也没给文本；
 * - failed：打开 / followup / 答案解析失败。
 */
export type SendToOutcome =
  | { ok: true; kind: 'sent'; sessionId: string }
  | { ok: true; kind: 'queued' | 'steered'; sessionId: string; messageId: string }
  | { ok: true; kind: 'answered' | 'answer-mode'; sessionId: string }
  | {
    ok: false;
    reason: 'not-found' | 'locked' | 'archived' | 'empty' | 'forbidden' | 'failed';
    sessionId: string;
    message?: string;
  };

/**
 * 修改会话标题的结果。
 *
 * - no-session：当前聊天没有已获取的会话（或目标不在已获取集合里）；
 * - invalid：标题规范化后为空；
 * - not-live：会话已关闭，写不了日志；
 * - archived：目标已归档（自动接回路径不替人取消归档）；
 * - locked：目标被别的客户端占着写句柄（自动接回路径不强抢）；
 * - not-found：盘上已经没有这个会话（自动接回路径给出）；
 * - failed：宿主读写失败。
 */
export type RenameSessionOutcome =
  | { ok: true; title: string }
  | {
    ok: false;
    reason: 'no-session' | 'invalid' | 'not-live' | 'archived' | 'locked' | 'not-found' | 'failed';
    message?: string;
  };

/**
 * 重发上一条用户消息的结果（`/retry` 与失败卡片共用）。
 *
 * - no-session：当前聊天没有已获取的会话；
 * - no-prompt：没有记住原文（插件重启后、或这一轮还没收到过用户消息）；
 * - failed：followup 抛错。
 */
export type RetryPromptOutcome =
  | ({ ok: true; sessionId: string } & PromptSubmission)
  | { ok: false; reason: 'no-session' | 'no-prompt' | 'failed'; message?: string };

/** 归档 / 取消归档结果 */
export interface ArchiveSessionOutcome {
  ok: boolean;
  /** not-found = 会话不存在；busy = 有工作停不下来；unavailable = 部署没有工作区服务 */
  reason?: 'not-found' | 'busy' | 'failed' | 'unavailable';
  message?: string;
  /** 因指向该会话而被改写的 per-chat 映射数（归档当前会话时 > 0） */
  remapped?: number;
  /** 归档前是否已经处于归档状态（幂等命中，未产生写入） */
  alreadyArchived?: boolean;
  /** 取消归档前本来就没有归档（幂等命中，未产生写入） */
  notArchived?: boolean;
}

/** 一个工作区的展示信息（`/new --dir <工作区>` 按标题 / 路径匹配用） */
export interface WorkspaceInfo {
  /** 显示标题（宿主自动标题 = 目录名） */
  title: string;
  /** 规范化目录路径 */
  path: string;
  /** 目录是否已不存在 */
  missing: boolean;
}

/**
 * 切换工作区结果（按 `reason` 区分失败原因）
 *
 * - missing：目标目录不存在 / 不是目录；
 * - ambiguous：标题匹配到多个工作区；
 * - not-found：既不是绝对路径，也没有同名工作区；
 * - unavailable：部署里没有 workspaceRegistry，不能按名字匹配工作区。
 */
export type ChangeWorkspaceOutcome =
  | {
    ok: true;
    /** 生效的工作区标题与绝对路径 */
    title: string;
    path: string;
    /** 宿主还没有这个工作区，会在下一条消息时创建 */
    isNew: boolean;
  }
  | { ok: false; reason: 'missing'; path: string }
  | { ok: false; reason: 'ambiguous'; matches: string[] }
  | { ok: false; reason: 'not-found'; arg: string }
  | { ok: false; reason: 'unavailable'; arg: string };

/** 一个工作区分组（/sessions 用） */
export interface WorkspaceGroup {
  /** 工作区 id；「未分组」固定为 `ungrouped` */
  id: string;
  /** 显示标题（宿主自动标题 = 目录名；未分组为「未分组」） */
  title: string;
  /** 规范化目录路径；未分组为空串 */
  path: string;
  /** 目录是否已不存在（未分组恒 false） */
  missing: boolean;
  /** 组内会话（先置顶、再按记账/创建时间顺序） */
  sessions: WorkspaceSession[];
  /** 是否被用户置顶（/sessions pin）；置顶工作区在全部会话里始终展示 */
  pinned?: boolean;
}
/** 把一条排队消息改成插话的结果（错误码已归一，不区分宿主服务缺失） */
export type SteerQueuedOutcome =
  | { ok: true }
  | { ok: false; reason: 'not-found' | 'steer-unavailable' | 'failed'; message?: string };

/** 删除一条排队消息的结果（宿主只区分「已不在队列」与其它失败） */
export type RemoveQueuedOutcome =
  | { ok: true }
  | { ok: false; reason: 'not-found' | 'failed'; message?: string };
