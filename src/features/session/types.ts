import type { EffortOption } from '../model-port.ts';
import type { ModelRoute } from '../model-port.ts';
import type { WorktreeReceiptFacts } from './worktree.ts';

export type { EffortOption } from '../model-port.ts';
export type {
  AgentPresetsLike,
  PermissionPresetsLike,
  SettingsDescriptorLike,
  SettingsLike,
} from '../host-port.ts';

export interface AgentOptionsLike {
  provider?: string;
  model?: string;
  /** 缺省用 provider 默认值 */
  reasoningEffort?: string;
}

export type AgentSetup = (agentCtx: unknown) => Promise<void> | void;

/** totalTokens 是上下文总量，不等于 input + output，展示时不要拿它当合计 */
export interface SessionUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}

export interface SessionEventLike {
  type: string;
  seq?: number;
  /** Unix epoch 毫秒（进度展示用；可能缺省） */
  time?: number;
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

export interface DshAgent {
  readonly id: string;
  readonly ctx: unknown;
  readonly status: 'idle' | 'running';
  readonly session: {
    readonly id: string;
    /** 会话头：只读列子会话祖先所需的派生关系，不拿它做状态判定 */
    readonly header?: {
      readonly id?: string;
      readonly cwd?: string;
      readonly parentSession?: string;
      readonly origin?: string;
    };
    readEvents(): Promise<readonly SessionEventLike[]>;
    /** 最近一次请求头，读会话实际生效的 provider/model/思考强度 */
    requestHeader?(): RequestHeaderLike | undefined;
  };
  cancel(cause: { kind: string }): void;
  followup(message: unknown): void;
  /** 插话：把消息交给最近一步消费（不中止当前轮） */
  steer(message: unknown): void;
  /** 插话前用它判断消息是否还在宿主的等待队列里 */
  readonly inbox: {
    readonly nextTurn: readonly { id: string }[];
    readonly nextStep: readonly { id: string }[];
  };
  whenIdle(): Promise<void>;
  /**
   * `select()` 往会话里 append 一条 `model/selection`，下一步生效；校验与部署默认值由调用方负责。
   */
  model: {
    select(selection: { provider: string; model: string; reasoningEffort?: string }): void;
  };
}

export type HostCommandRun =
  /** 登记簿里没有这条命令（当前 preset / 组合包没装它） */
  | { kind: 'unsupported' }
  /** 宿主执行完，成败与文本都由宿主决定 */
  | { kind: 'success'; text?: string }
  | { kind: 'error'; text?: string }
  /** 宿主抛错：只把 message 包出来，插件不判断语义 */
  | { kind: 'threw'; message: string };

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

export interface EffortView {
  /** 模型支持的档位；undefined = 当前模型不支持思考强度（或宿主没给元数据） */
  options?: EffortOption[];
  /** 当前生效档位（会话选择合法时是它，否则模型默认值） */
  current?: EffortOption;
  /** true = 显示的是模型默认值（会话与部署都没有显式设置） */
  defaulted: boolean;
}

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
  get(sessionId: string): DshAgent | undefined;
  list(): readonly DshAgent[];
  resume(options: {
    resumeSessionId: string;
    agentOptions?: AgentOptionsLike;
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
  create(options: {
    sessionId: string;
    meta?: { cwd?: string; isSeeded?: boolean; parentSession?: string; agentPreset?: string };
    seed?: readonly unknown[];
    /** seeded fork 的继承前缀长度 */
    inheritedEventCount?: number;
    agentOptions?: AgentOptionsLike;
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
}

export interface PresetEntry {
  id: string;
  name?: string;
  description?: string;
  isDefault?: boolean;
}

export interface PermissionPresetEntry {
  id: string;
  name?: string;
  description?: string;
}

export interface ModelSettingsView {
  hasSession: boolean;
  current: ModelRoute;
  default: ModelRoute;
}

export interface EffortSettingsView {
  hasSession: boolean;
  options?: EffortOption[];
  current?: EffortOption;
  currentDefaulted: boolean;
  default?: EffortOption;
  defaultDefaulted: boolean;
}

export interface PresetSettingsView {
  hasSession: boolean;
  current?: string;
  default?: string;
}

export interface PermissionSettingsView {
  hasSession: boolean;
  current?: string;
  /** 无会话时已经按过 auto，下一条消息建的会话会用它 */
  pendingAuto: boolean;
  default?: string;
}

export interface SettingWriteOptions {
  writeDefault?: boolean;
}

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

export interface PresetComposition {
  agentPreset?: string;
  setup?: AgentSetup;
}

/** `handle` 只在 create/resume 时有；借来的 agent 只能 cancel，卸载时丢引用 */
export interface SessionRecord {
  sessionKey: string;
  sessionId: string;
  agent: DshAgent;
  handle?: DshAgentHandle;
  agentPreset?: string;
  /** 最近一条用户消息（agent 实际看到的 body）；宿主没有重跑已结束一轮的 API，重发只能靠它再开一轮 */
  lastPrompt?: string;
}

export interface SessionTargetRef {
  sessionId: string;
  title?: string;
}

export type SessionTargetResolution =
  | { ok: true; target: SessionTargetRef }
  | { ok: false; error: string };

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

/** 随本次回执发一次，不能挂到记录上 */
export interface SessionCreationFacts {
  worktreeReceipt?: WorktreeReceiptFacts;
  teamError?: string;
  settingWarning?: string;
}

export interface SessionOpenResult extends SessionCreationFacts {
  record: SessionRecord;
}

export interface SessionPromptOutcome extends SessionCreationFacts {
  sessionId: string;
  promptError?: string;
  /** 解析/确认后的工作区（无参数且不建树时省略） */
  workspace?: ChangeWorkspaceOutcome;
}

export type BeginNewSessionOutcome =
  | { ok: true; workspace?: ChangeWorkspaceOutcome }
  | { ok: false; workspace: ChangeWorkspaceOutcome };

export type BackgroundSessionOutcome =
  | { ok: false; reason: 'no-workspace' }
  | { ok: false; reason: 'workspace'; workspace: ChangeWorkspaceOutcome }
  | (SessionPromptOutcome & { ok?: never });

export interface WorktreeInfo {
  branch: string;
  baseCommit: string;
  path: string;
}

export interface SessionStatus {
  active: boolean;
  sessionId?: string;
  provider?: string;
  model?: string;
  preset?: string;
  messageCount?: number;
}

export interface TokenUsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** used = 该轮请求的上下文总量（totalTokens），window = 模型窗口，二者来自不同事件 */
export interface SessionContextUsage {
  used?: number;
  window?: number;
  provider?: string;
  model?: string;
}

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



export interface WorkspaceSession {
  id: string;
  title?: string;
  /** 创建时间（Unix epoch ms） */
  createdAt: number;
  /** 最近人类消息时间（Unix epoch ms）；列表按它倒序并展示 */
  updatedAt: number;
  current: boolean;
  live: boolean;
  running: boolean;
  /** 已获取会话名下仍在跑（running / stopping）的后台任务数；未知一律按 0，不拿会话日志重放猜 */
  liveJobs: number;
  /** 仍在生成的子会话数（含隔代），不在已获取集合里；状态按宿主 agent 注册表现查 */
  runningChildren: number;
  isSeeded: boolean;
  /** 归档只隐藏，日志仍在，可取消归档 */
  archived: boolean;
  /**
   * 是否建过工作树（宿主 worktree 投影非空）。
   *
   * `undefined` = 还没查或查不到（无投影 / 读取失败）；列表只为当前页补全，
   * 渲染层只认 `true` 标图标，不把「查不到」说成「没有」。
   */
  worktree?: boolean;
  /** 归档页用它区分同名会话 */
  workspace?: string;
}

export interface StopActivityOutcome {
  /** 是否中止了正在生成的轮次 */
  cancelled: boolean;
  /** 已请求停止的后台任务数（宿主真正受理的数量） */
  jobs: number;
}

export interface StopAllActivityOutcome {
  /** 被中止生成的会话 id */
  cancelled: string[];
  /** 已请求停止的后台任务总数 */
  jobs: number;
}

export interface BusySession {
  sessionId: string;
  running: boolean;
  /** 名下仍在跑（running / stopping）的后台任务数 */
  liveJobs: number;
}

export interface SwitchSessionOutcome {
  ok: boolean;
  reason?: 'not-found' | 'locked' | 'archived' | 'failed';
  message?: string;
  /** 目标会话原先已归档，本次恢复时顺带取消了归档 */
  unarchived?: boolean;
}

/** none = 没有指针，或指针指向的会话已不存在/已归档；failed = 这一次没接回来，指针保持原样 */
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

/** 新开一轮 / 排队等本轮结束 / 插话到下一步 */
export type PromptPlacement = 'started' | 'queued' | 'steered';

/** 消息 id 用于精确插话，落点用于回执 */
export interface PromptSubmission {
  messageId: string;
  placement: PromptPlacement;
}

/** answer-mode = 目标在等答案，已进入下一条消息作答模式；empty = 没有待答问题也没给文本 */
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

/** no-session = 目标没有可直接改名的已获取记录；`/sessions rename` 对冷会话会先接回 */
export type RenameSessionOutcome =
  | { ok: true; title: string }
  | {
    ok: false;
    reason: 'no-session' | 'invalid' | 'not-live' | 'archived' | 'locked' | 'not-found' | 'failed';
    message?: string;
  };

/** no-prompt = 没记住上一条用户消息（插件重启或从未提交过）；failed = 重新提交失败 */
export type RetryPromptOutcome =
  | ({ ok: true; sessionId: string } & PromptSubmission)
  | { ok: false; reason: 'no-session' | 'no-prompt' | 'failed'; message?: string };

/** 归档 / 取消归档结果 */
export interface ArchiveSessionOutcome {
  ok: boolean;
  /** not-found = 会话不存在；busy = 有工作停不下来 */
  reason?: 'not-found' | 'busy' | 'failed';
  message?: string;
  /** 归档前是否已经处于归档状态（幂等命中，未产生写入） */
  alreadyArchived?: boolean;
  /** 取消归档前本来就没有归档（幂等命中，未产生写入） */
  notArchived?: boolean;
}

export interface WorkspaceInfo {
  /** 宿主工作区 id */
  id: string;
  /** 工作区短 id：`$` 加 id 前 8 位 */
  shortId: string;
  /** 显示标题（宿主自动标题 = 目录名） */
  title: string;
  /** 规范化目录路径 */
  path: string;
  /** 目录是否已不存在 */
  missing: boolean;
}

/** 一个目录对应的工作区信息；目录不在 registry 里时没有 id 与短 id */
export interface WorkspaceDetail {
  id?: string;
  shortId?: string;
  title: string;
  path: string;
  missing: boolean;
}

/**
 * 切换工作区结果（按 `reason` 区分失败原因）
 *
 * - missing：目标目录不存在 / 不是目录；
 * - ambiguous：短 id 前缀匹配到多个工作区；
 * - too-short：工作区短 id 不足 4 位；
 * - not-found：既不是绝对路径，也没有匹配的工作区短 id。
 */
export type ChangeWorkspaceOutcome =
  | {
    ok: true;
    /** 生效的目录标题与绝对路径 */
    title: string;
    path: string;
    /** 宿主还没有这个工作区，会在下一条消息时创建 */
    isNew: boolean;
  }
  | { ok: false; reason: 'missing'; path: string }
  | { ok: false; reason: 'ambiguous'; matches: string[] }
  | { ok: false; reason: 'too-short'; arg: string }
  | { ok: false; reason: 'not-found'; arg: string }
  | { ok: false; reason: 'not-absolute'; arg: string };

export interface WorkspaceGroup {
  /** 工作区 id；「未分组」固定为 `ungrouped` */
  id: string;
  /** 工作区短 id（`$` 加 8 位） */
  shortId?: string;
  /** 宿主自动标题 = 目录名 */
  title: string;
  /** 规范化目录路径；未分组为空串 */
  path: string;
  missing: boolean;
  /** 先置顶会话（按置顶顺序）、再按最近人类消息时间倒序 */
  sessions: WorkspaceSession[];
  /** 置顶组按最近置顶在前，其余保持宿主顺序 */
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
