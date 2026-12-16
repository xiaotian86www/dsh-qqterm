/**
 * 宿主 API 适配层 — 收口宿主服务的读取与降级。
 *
 * 调用方只依赖本模块的稳定签名，不直接假设宿主形态。功能层需要的一切语义
 * （会话、agent 操作、模型/预设/权限目录、事件、投影）都在这里翻译；宿主
 * 服务对象、投影键与 SDK 形状不出这一层。
 */
import type { Context } from '@deepseek-ai/cordis';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { basename } from 'node:path';
import { optionalService, errorMessage, shortSessionId } from '../features/shared/utils.ts';
import { applySessionMentions, collectSessionRefIds } from '../features/shared/session-reference.ts';
import type {
  AdapterLogger,
  AgentCancelCause,
  AgentCreateOptions,
  AgentDisposedEvent,
  AgentHandle,
  AgentInbox,
  AgentInboxItem,
  AgentPort,
  AgentRequestHeader,
  AgentResumeOptions,
  AgentToken,
  CreatedWorktreeLike,
  HostApprovalOutcome,
  HostApprovalRequest,
  HostCommandExecution,
  HostModelEntry,
  HostModelProvider,
  HostModelSelectionState,
  HostPendingQuestion,
  HostPort,
  HostQuestion,
  HostQuestionRequest,
  HostQuestionResult,
  HostReasoningInfo,
  HostSelection,
  HostSessionEvent,
  HostSessionInfo,
  HostToolResultView,
  HostWorktreeCreation,
  HostWorkspaceInfo,
  PermissionPresetInfo,
  QueueRemoveOutcome,
  QueueSteerOutcome,
  SessionArchiveOutcome,
  SessionEvent,
  SessionEventData,
  SessionHeaderLike,
  SessionRenameOutcome,
} from '../features/host-port.ts';
export type * from '../features/host-port.ts';

/** 宿主原始 question/approval 请求里用得到的字段 */
interface RawQuestionRequestLike {
  questions?: unknown;
  agent?: { id?: unknown };
  signal?: AbortSignal;
}
interface RawApprovalRequestLike {
  agent?: { id?: unknown; session?: { snapshotEvents?(): readonly unknown[] } };
  toolName?: unknown;
  callId?: unknown;
  reason?: unknown;
  signal?: AbortSignal;
}

const APPROVAL_COMMAND_CLIP = 500;

/** 从会话日志按 callId 找回被 gate 的命令；没有 live session 时只是拿不到命令原文 */
function approvalCommandOf(req: RawApprovalRequestLike): string | undefined {
  if (typeof req.callId !== 'string') return undefined;
  const events = req.agent?.session?.snapshotEvents?.();
  if (!Array.isArray(events)) return undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i] as { type?: unknown; data?: { callId?: unknown; arguments?: unknown } } | undefined;
    if (!event || event.type !== 'tool/call') continue;
    const data = event.data;
    if (String(data?.callId) !== req.callId) continue;
    const raw = data?.arguments;
    if (typeof raw !== 'string') return undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed !== null && typeof parsed === 'object' && 'command' in parsed) {
        const command = (parsed as { command?: unknown }).command;
        if (typeof command === 'string') return command;
      }
    } catch {
      // 非 JSON，回退到原始字符串
    }
    return raw.length <= APPROVAL_COMMAND_CLIP ? raw : `${raw.slice(0, APPROVAL_COMMAND_CLIP)}…`;
  }
  return undefined;
}

/** agents 服务最小契约：按会话 id 取 live agent，create/resume 返回带 agent 与 dispose 的句柄 */
interface RawAgentsRegistryLike {
  get(sessionId: string): unknown;
  create(options: AgentCreateOptions): Promise<RawAgentHandleLike>;
  resume(options: AgentResumeOptions): Promise<RawAgentHandleLike>;
}

interface RawAgentHandleLike {
  agent?: unknown;
  dispose?(): Promise<void> | void;
}

/** 宿主 live agent 的最小形状（只在此层解析，功能层只拿 token） */
interface RawAgentLike {
  readonly id?: unknown;
  readonly status?: unknown;
  cancel?(cause: AgentCancelCause): void;
  steer?(message: unknown): unknown;
  followup?(message: unknown): unknown;
  model?: { select?(selection: HostSelection): void };
  inbox?: unknown;
  session?: {
    readonly header?: { readonly cwd?: unknown };
    requestHeader?(): unknown;
    snapshotEvents?(): readonly SessionEvent[];
  };
}

/** 会话引用服务的最小契约 */
interface RawSessionReferenceResolverLike {
  remoteExportCandidates(
    agent: unknown,
    query: string,
    signal: AbortSignal,
  ): Promise<readonly { sessionId: string; mention: string }[]>;
}

/** 现读跨会话引用服务；服务在但形状不对按缺失处理 */
function sessionReferenceResolverOf(ctx: Context): RawSessionReferenceResolverLike | undefined {
  const resolver = optionalService<RawSessionReferenceResolverLike>(ctx, 'sessionReferenceResolver');
  return resolver !== undefined && typeof resolver.remoteExportCandidates === 'function'
    ? resolver
    : undefined;
}

/** 候选表按这次要引用的 id 收窄；短 id 与完整 id 都进表 */
function mentionMapFor(
  candidates: readonly { sessionId: string; mention: string }[],
  refIds: readonly string[],
): Map<string, string> {
  const wanted = new Set(refIds);
  const map = new Map<string, string>();
  for (const candidate of candidates) {
    if (typeof candidate.mention !== 'string' || candidate.mention === '') continue;
    const short = shortSessionId(candidate.sessionId);
    if (!wanted.has(candidate.sessionId) && !wanted.has(short)) continue;
    map.set(candidate.sessionId, candidate.mention);
    map.set(short, candidate.mention);
  }
  return map;
}

/** 宿主 worktrees / agentTeams 的最小契约：它们收的是 agent 对象 */
interface RawWorktreeServiceLike {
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

interface RawTeamServiceLike {
  setEnabled(agent: unknown, enabled: boolean, signal?: AbortSignal): Promise<void>;
}

/** 权限预设服务最小契约 */
interface RawPermissionPresetsLike {
  readonly names?: readonly string[];
  readonly defaultPreset?: string;
  current?(session: unknown): string;
  set?(session: unknown, name: string): void;
  optionOf?(name: string): { value?: string; name?: string; description?: string } | undefined;
  catalog?(): {
    options?: readonly { value?: string; name?: string; description?: string }[];
    defaultOptions?: readonly { value?: string; name?: string; description?: string }[];
    defaultPreset?: string;
  } | undefined;
}

/** agent-presets 服务最小契约 */
interface RawAgentPresetsLike {
  readonly defaultId?: string;
  resolve?(id?: string): Promise<{ id: string; broken?: string }>;
  mount?(agentCtx: unknown, id?: string): Promise<unknown>;
  list?(): Promise<Array<{ id: string; name?: string; description?: string; broken?: string; isDefault?: boolean }>>;
}

interface RawSessionProjectionsLike {
  snapshot(session: unknown, keys?: readonly string[]): { values?: Record<string, unknown> } | undefined;
  stateOf(session: unknown, key: string): unknown;
}

interface RawCommandsRegistryLike {
  find(agent: unknown, name: string): unknown;
  execute(
    agent: unknown,
    line: string,
    attachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<{ result: { kind: 'success' | 'error'; text?: string } } | undefined>;
}

interface RawAgentDefaultModelLike {
  currentSelection(): { provider?: unknown; model?: unknown; reasoningEffort?: unknown } | undefined;
  saveSelection(selection: HostSelection): Promise<void>;
}

interface RawLlmServiceLike {
  listProviders(): readonly { id?: unknown; name?: unknown }[];
  listModels(providerId: string): Promise<readonly { id?: unknown; name?: unknown }[]>;
  resolveModelInfo?(
    providerId: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{
    reasoning?: {
      efforts?: readonly { id?: unknown; name?: unknown; description?: unknown }[];
      defaultEffort?: unknown;
    };
  } | undefined>;
}

interface RawSettingsLike {
  update(ns: string, patch: Record<string, unknown>, expectedRevision?: number): Promise<void>;
}

interface RawWorkspaceRegistryLike {
  list(): readonly {
    id?: unknown;
    path?: unknown;
    title?: unknown;
    sessionIds?: unknown;
  }[];
  readonly archivedSessionIds?: readonly string[];
  readonly pinnedSessionIds?: readonly string[];
  create(path: string): Promise<{ path?: unknown; title?: unknown; attachSession(id: string): Promise<void> }>;
  attachSession(sessionId: string, path: string): Promise<void>;
  archiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>;
  unarchiveSession(sessionId: string): Promise<void>;
}

/** 工具注册表最小契约：只取结构化展示能力 */
interface ToolPresentationRegistry {
  get(name: string, scope?: unknown): {
    presentResult?(args: unknown, result: unknown): unknown;
  } | undefined;
}

/** jobs 服务最小契约 */
interface JobsRegistryLike {
  list(caller?: string): ReadonlyArray<{
    readonly id: string;
    readonly owner?: string;
    readonly status?: string;
  }>;
  kill(id: string, caller?: string, reason?: string): 'requested' | 'already-finished';
}

/** subprocess 服务最小契约（只跑只读命令：解析可执行文件 + 收集 stdout） */
interface SubprocessLike {
  resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>;
  spawn(spec: {
    argv: readonly string[];
    cwd: string;
    env?: Readonly<Record<string, string>>;
    signal?: AbortSignal;
    graceMs: number;
    stdio: {
      stdin: 'ignore';
      stdout: { maxBytes: number };
      stderr: { maxBytes: number };
    };
  }): SubprocessHandleLike;
}

interface SubprocessHandleLike {
  readonly collected: { readonly stdout: { readFrom(fromByte: number): { text: string } } };
  readonly done: Promise<{ exitCode: number | null }>;
  terminate(): void;
  waitForExit(): Promise<unknown>;
}

const HEAD_TIMEOUT_MS = 5_000;

async function gitStdout(
  subprocess: SubprocessLike,
  git: string,
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
): Promise<string | undefined> {
  const child = subprocess.spawn({
    argv: [git, '-C', cwd, ...args],
    cwd,
    env: { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    signal,
    graceMs: 1_000,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4_096 }, stderr: { maxBytes: 4_096 } },
  });
  try {
    const { exitCode } = await child.done;
    if (exitCode !== 0) return undefined;
    const text = child.collected.stdout.readFrom(0).text.trim();
    return text === '' ? undefined : text;
  } finally {
    child.terminate();
    await child.waitForExit().catch(() => undefined);
  }
}

const DEFAULT_WORKSPACE_TITLE = 'default-workspace';

interface SessionPersistenceLike {
  stat(id: string): Promise<{ header?: SessionHeaderLike } | undefined>;
}

interface SessionQueryLike {
  listSessions(signal?: AbortSignal): Promise<readonly unknown[]>;
  readTitleSnapshots(ids: readonly string[]): Promise<readonly unknown[]>;
  readSession?(sessionId: string): Promise<{ events?: readonly unknown[] } | undefined>;
  inspectSession?<T>(sessionId: string, read: (session: unknown) => T): Promise<T>;
}

interface SessionTitleLike {
  rename(session: unknown, title: string): { title?: unknown } | undefined;
}

interface SessionControllerLike {
  list?(request: object, signal?: AbortSignal): Promise<{ items?: readonly unknown[] } | undefined>;
  updateQueue?(request: {
    sessionId: string;
    itemId: string;
    action: { kind: 'steer' } | { kind: 'remove' };
  }): Promise<{ accepted?: boolean } | undefined>;
}

interface WorkingDirectoryLike {
  defaultDirectory?: unknown;
  get?: (target: unknown) => unknown;
}

function hostSessionFrom(record: unknown): HostSessionInfo | undefined {
  const raw = record as { header?: unknown; live?: unknown } | null | undefined;
  const header = raw?.header as Record<string, unknown> | null | undefined;
  if (!header || typeof header !== 'object') return undefined;

  const id = header['id'];
  if (typeof id !== 'string' || id === '') return undefined;

  return {
    id,
    createdAt: typeof header['createdAt'] === 'number' ? header['createdAt'] : 0,
    updatedAt: typeof header['createdAt'] === 'number' ? header['createdAt'] : 0,
    isSeeded: header['isSeeded'] === true,
    live: raw?.live === true,
    blank: false,
    ...(typeof header['cwd'] === 'string' ? { cwd: header['cwd'] } : {}),
    ...(typeof header['parentSession'] === 'string' ? { parentSession: header['parentSession'] } : {}),
    ...(header['origin'] === 'subagent' ? { origin: 'subagent' as const } : {}),
  };
}

function collectTitles(results: readonly unknown[], sink: Map<string, string>): void {
  for (const result of results) {
    const item = result as {
      sessionId?: unknown;
      status?: unknown;
      value?: { title?: { title?: unknown } };
    } | null;
    if (item?.status !== 'fulfilled') continue;
    const id = typeof item.sessionId === 'string' ? item.sessionId : undefined;
    const title = item.value?.title?.title;
    if (id !== undefined && typeof title === 'string' && title !== '') sink.set(id, title);
  }
}

async function sessionListMeta(
  controller: SessionControllerLike | undefined,
  logger?: AdapterLogger,
): Promise<{ recency: Map<string, number>; blank: Set<string> }> {
  const recency = new Map<string, number>();
  const blank = new Set<string>();
  if (typeof controller?.list !== 'function') return { recency, blank };
  try {
    const result = await controller.list({});
    for (const item of result?.items ?? []) {
      const raw = item as { sessionId?: unknown; updatedAt?: unknown; blank?: unknown } | null;
      if (raw === null || typeof raw.sessionId !== 'string') continue;
      if (typeof raw.updatedAt === 'number') recency.set(raw.sessionId, raw.updatedAt);
      if (raw.blank === true) blank.add(raw.sessionId);
    }
  } catch (err) {
    logger?.warn?.(`host adapter: sessionController.list 失败，活跃时间回退成创建时间: ${errorMessage(err)}`);
  }
  return { recency, blank };
}

function optionalSessionController(ctx: Context): SessionControllerLike | undefined {
  return optionalService<SessionControllerLike>(ctx, 'sessionController');
}

function optionalWorkspaceRegistry(ctx: Context): RawWorkspaceRegistryLike | undefined {
  return optionalService<RawWorkspaceRegistryLike>(ctx, 'workspaceRegistry');
}

/** 把宿主 inbox 的未知形状规整成 {nextTurn,nextStep} 的 id 列表 */
function normalizeInbox(raw: unknown): AgentInbox {
  let source = raw;
  if (typeof source === 'function') {
    try {
      source = (source as () => unknown)();
    } catch {
      source = undefined;
    }
  }
  const item = (value: unknown): AgentInboxItem[] => {
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry): AgentInboxItem[] => {
      if (typeof entry === 'string' && entry !== '') return [{ id: entry }];
      const id = entry !== null && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined;
      return typeof id === 'string' && id !== '' ? [{ id }] : [];
    });
  };
  const object = source as { nextTurn?: unknown; nextStep?: unknown } | null | undefined;
  return {
    nextTurn: item(object?.nextTurn),
    nextStep: item(object?.nextStep),
  };
}

const AGENT_PRESET_SETTINGS_NS = 'agent-preset-registry';
const PERMISSION_SETTINGS_NS = 'permission';

export function createHostAdapter(ctx: Context, logger?: AdapterLogger): HostPort & AgentPort {
  const host = ctx as unknown as {
    sessionPersistence: SessionPersistenceLike;
    sessionQuery: SessionQueryLike;
    sessionTitle: SessionTitleLike;
    workingDirectory?: WorkingDirectoryLike;
  };
  const persistence = host.sessionPersistence;
  const query = host.sessionQuery;
  const titleService = host.sessionTitle;

  const registryNow = (): RawWorkspaceRegistryLike | undefined => optionalWorkspaceRegistry(ctx);

  const rawAgents = (): RawAgentsRegistryLike | undefined => {
    try {
      return optionalService<RawAgentsRegistryLike>(ctx, 'agents');
    } catch {
      return undefined;
    }
  };

  const liveAgent = (sessionId: string): RawAgentLike | undefined => {
    try {
      const agent = rawAgents()?.get(sessionId);
      return agent !== undefined && agent !== null && typeof agent === 'object' ? agent as RawAgentLike : undefined;
    } catch {
      return undefined;
    }
  };
  const liveSession = (sessionId: string): unknown => liveAgent(sessionId)?.session;
  const agentOf = (token: AgentToken): RawAgentLike | undefined => (
    token !== null && typeof token === 'object' ? token as RawAgentLike : undefined
  );

  const makeUserMessage = (text: string): { id: string } => createUserMessage({
    content: [{ type: 'text' as const, text }],
    source: { kind: 'user' },
  });

  const wrapHandle = (raw: RawAgentHandleLike): AgentHandle => {
    const agent = raw?.agent ?? raw;
    return {
      token: agent as AgentToken,
      dispose: async () => {
        if (typeof raw?.dispose === 'function') await raw.dispose();
      },
    };
  };

  const updateQueueAction = async (
    sessionId: string,
    itemId: string,
    action: { kind: 'steer' } | { kind: 'remove' },
  ): Promise<{ ok: true } | { ok: false; code?: string; message?: string }> => {
    const current = optionalSessionController(ctx);
    if (typeof current?.updateQueue !== 'function') return { ok: false };
    try {
      const result = await current.updateQueue({ sessionId, itemId, action });
      if (result?.accepted === false) return { ok: false };
      return { ok: true };
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      return {
        ok: false,
        ...(typeof code === 'string' ? { code } : {}),
        message: errorMessage(err),
      };
    }
  };

  const workspaceList = (): HostWorkspaceInfo[] => {
    const registry = registryNow();
    if (registry === undefined) return [];
    try {
      return registry.list().flatMap((workspace) => {
        if (typeof workspace?.path !== 'string' || typeof workspace.id !== 'string') return [];
        const sessionIds = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [];
        const title = typeof workspace.title === 'string' && workspace.title !== ''
          ? workspace.title
          : basename(workspace.path);
        return [{ id: workspace.id, title, path: workspace.path, sessionIds: [...sessionIds] as string[] }];
      });
    } catch (err) {
      logger?.warn?.(`host adapter: workspaceRegistry.list 失败: ${errorMessage(err)}`);
      return [];
    }
  };

  let questionHandler: ((request: HostQuestionRequest) => Promise<HostQuestionResult | undefined> | undefined) | undefined;
  let approvalHandler: ((request: HostApprovalRequest) => Promise<HostApprovalOutcome | undefined> | undefined) | undefined;
  const eventCtx = ctx as unknown as {
    on?(event: string, handler: (...args: unknown[]) => unknown, options?: { global?: boolean; prepend?: boolean }): void;
  };
  let questionSubscribed = false;
  let approvalSubscribed = false;
  const subscribeQuestion = (): void => {
    if (questionSubscribed || typeof eventCtx.on !== 'function') return;
    questionSubscribed = true;
    eventCtx.on('user-questions/request', (raw, next) => {
      const request = raw as RawQuestionRequestLike;
      const sessionId = request?.agent?.id;
      const nextFn = next as () => Promise<unknown>;
      if (questionHandler === undefined || typeof sessionId !== 'string' || sessionId === '') return nextFn();
      const result = questionHandler({
        sessionId,
        questions: (Array.isArray(request.questions) ? request.questions : []) as HostQuestion[],
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        next: next as () => Promise<HostQuestionResult>,
      });
      return result === undefined ? nextFn() : result;
    }, { global: true, prepend: true });
  };
  const subscribeApproval = (): void => {
    if (approvalSubscribed || typeof eventCtx.on !== 'function') return;
    approvalSubscribed = true;
    eventCtx.on('approval/request', (raw, next) => {
      const request = raw as RawApprovalRequestLike;
      const sessionId = request?.agent?.id;
      const nextFn = next as () => Promise<unknown>;
      if (approvalHandler === undefined || typeof sessionId !== 'string' || sessionId === '') return nextFn();
      const command = approvalCommandOf(request);
      const result = approvalHandler({
        sessionId,
        toolName: typeof request.toolName === 'string' ? request.toolName : '',
        ...(typeof request.callId === 'string' ? { callId: request.callId } : {}),
        ...(command === undefined ? {} : { command }),
        ...(typeof request.reason === 'string' ? { reason: request.reason } : {}),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        next: next as () => Promise<HostApprovalOutcome>,
      });
      return result === undefined ? nextFn() : result;
    }, { global: true, prepend: true });
  };

  const settingsUpdate = async (ns: string, patch: Record<string, unknown>): Promise<void> => {
    const service = optionalService<RawSettingsLike>(ctx, 'settings');
    if (service === undefined) throw new Error('settings 服务不可用');
    await service.update(ns, patch);
  };

  const permissionRaw = (): RawPermissionPresetsLike => {
    const raw = optionalService<RawPermissionPresetsLike>(ctx, 'permissionPresets');
    if (raw === undefined) throw new Error('permissionPresets 服务不可用');
    return raw;
  };
  const sessionOf = (sessionId: string): unknown => {
    const session = liveSession(sessionId);
    if (session === undefined) throw new Error('会话不在线');
    return session;
  };

  return {
    // ── AgentPort ──

    liveToken(sessionId) {
      const agent = liveAgent(sessionId);
      return agent === undefined ? undefined : agent as AgentToken;
    },

    status(token) {
      const agent = agentOf(token);
      if (agent === undefined) return undefined;
      const value = agent.status;
      if (value === 'running') return 'running';
      if (value === 'stopped' || value === 'disposed' || value === 'failed') return 'stopped';
      return 'idle';
    },

    cancel(token, cause) {
      const agent = agentOf(token);
      if (agent === undefined) return;
      agent.cancel?.(cause);
    },

    steer(token, text) {
      const agent = agentOf(token);
      if (agent === undefined) throw new Error('会话不在线');
      const message = makeUserMessage(text);
      if (typeof agent.steer !== 'function') throw new Error('宿主 agent 不支持插话');
      agent.steer(message);
      return message.id;
    },

    followup(token, text) {
      const agent = agentOf(token);
      if (agent === undefined) throw new Error('会话不在线');
      const message = makeUserMessage(text);
      if (typeof agent.followup !== 'function') throw new Error('宿主 agent 不支持 followup');
      agent.followup(message);
      return message.id;
    },

    selectModel(token, selection) {
      const agent = agentOf(token);
      if (agent === undefined || typeof agent.model?.select !== 'function') throw new Error('会话不在线');
      agent.model.select(selection);
    },

    requestHeader(token) {
      const agent = agentOf(token);
      try {
        const header = agent?.session?.requestHeader?.();
        return header as AgentRequestHeader | undefined;
      } catch {
        return undefined;
      }
    },

    inbox(token) {
      const agent = agentOf(token);
      return normalizeInbox(agent?.inbox);
    },

    headerCwd(token) {
      const cwd = agentOf(token)?.session?.header?.cwd;
      return typeof cwd === 'string' && cwd !== '' ? cwd : undefined;
    },

    onDisposed(handler) {
      (ctx as unknown as {
        on(event: string, handler: (payload: unknown) => void, options?: { global?: boolean }): void;
      }).on('agent/disposed', (payload) => {
        const agent = (payload as { agent?: unknown } | null)?.agent;
        if (agent === null || typeof agent !== 'object') return;
        const id = (agent as { id?: unknown }).id;
        if (typeof id !== 'string' || id === '') return;
        const event: AgentDisposedEvent = { sessionId: id, token: agent as AgentToken };
        handler(event);
      }, { global: true });
    },

    async create(options) {
      const registry = rawAgents();
      if (registry === undefined) throw new Error('agents 服务不可用');
      return wrapHandle(await registry.create(options));
    },

    async resume(options) {
      const registry = rawAgents();
      if (registry === undefined) throw new Error('agents 服务不可用');
      return wrapHandle(await registry.resume(options));
    },

    // ── HostPort: 会话事件与问答题 ──

    sessionEvents(sessionId) {
      const session = liveSession(sessionId) as { snapshotEvents?: () => readonly SessionEvent[] } | undefined;
      return session?.snapshotEvents?.() ?? [];
    },

    async sessionLog(sessionId) {
      if (typeof query.readSession !== 'function') return undefined;
      try {
        const snapshot = await query.readSession(sessionId);
        const events = snapshot?.events;
        if (!Array.isArray(events)) return undefined;
        return events.flatMap((event): HostSessionEvent[] => {
          if (event === null || typeof event !== 'object') return [];
          const record = event as { seq?: unknown; type?: unknown; data?: unknown; time?: unknown; message?: unknown };
          if (typeof record.seq !== 'number' || typeof record.type !== 'string') return [];
          return [{
            seq: record.seq,
            type: record.type,
            ...(typeof record.time === 'number' ? { time: record.time } : {}),
            ...(record.data !== undefined ? { data: record.data as SessionEventData } : {}),
            ...(record.message !== undefined ? { message: record.message as SessionEvent['message'] } : {}),
          }];
        });
      } catch (err) {
        logger?.warn?.(`host adapter: sessionQuery.readSession 失败: ${errorMessage(err)}`);
        return undefined;
      }
    },

    async pendingQuestions(sessionId) {
      const projections = optionalService<RawSessionProjectionsLike>(ctx, 'sessionProjections');
      if (projections === undefined || typeof query.inspectSession !== 'function') return undefined;
      try {
        return await query.inspectSession<HostPendingQuestion[]>(sessionId, (session) => {
          const snapshot = projections.snapshot(session, ['userQuestions']);
          const view = snapshot?.values?.userQuestions as { active?: unknown } | undefined;
          if (!Array.isArray(view?.active)) return [];
          const waiting: HostPendingQuestion[] = [];
          for (const item of view.active) {
            if (item === null || typeof item !== 'object') continue;
            const entry = item as { callId?: unknown; questions?: unknown };
            if (typeof entry.callId !== 'string' || !Array.isArray(entry.questions)) continue;
            waiting.push({ callId: entry.callId, questions: entry.questions });
          }
          return waiting;
        });
      } catch (err) {
        logger?.warn?.(`host adapter: sessionProjections.snapshot 失败: ${errorMessage(err)}`);
        return undefined;
      }
    },

    async sessionHeader(sessionId) {
      try {
        return (await persistence.stat(sessionId))?.header;
      } catch {
        return undefined;
      }
    },

    async sessionExists(sessionId) {
      return (await persistence.stat(sessionId)) !== undefined;
    },

    async attachSessionToWorkspace(sessionId, cwd) {
      const registry = registryNow();
      if (registry === undefined) return;
      try {
        const workspace = await registry.create(cwd);
        await workspace.attachSession(sessionId);
        logger?.debug?.(`host adapter: attached session ${sessionId} to workspace ${typeof workspace.path === 'string' ? workspace.path : cwd}`);
      } catch (err) {
        logger?.warn?.(`host adapter: workspace attach failed for ${sessionId}: ${errorMessage(err)}`);
      }
    },

    async listSessions() {
      try {
        const [records, meta] = await Promise.all([
          query.listSessions(),
          sessionListMeta(optionalSessionController(ctx), logger),
        ]);
        return records
          .map((record) => hostSessionFrom(record))
          .filter((info): info is HostSessionInfo => info !== undefined)
          .map((info) => {
            const updatedAt = meta.recency.get(info.id);
            return {
              ...info,
              ...(meta.blank.has(info.id) ? { blank: true } : {}),
              ...(updatedAt === undefined ? {} : { updatedAt }),
            };
          });
      } catch (err) {
        logger?.warn?.(`host adapter: sessionQuery.listSessions 失败: ${errorMessage(err)}`);
        return [];
      }
    },

    async sessionTitles(ids) {
      const titles = new Map<string, string>();
      if (ids.length === 0) return titles;
      try {
        collectTitles(await query.readTitleSnapshots(ids), titles);
      } catch (err) {
        logger?.warn?.(`host adapter: 批量读取会话标题失败: ${errorMessage(err)}`);
      }
      return titles;
    },

    async sessionWorktree(sessionId) {
      const projections = optionalService<RawSessionProjectionsLike>(ctx, 'sessionProjections');
      if (projections === undefined || typeof query.inspectSession !== 'function') return undefined;
      try {
        return await query.inspectSession<boolean>(sessionId, (session) => {
          const snapshot = projections.snapshot(session, ['worktree']);
          const created = (snapshot?.values?.worktree as { created?: unknown } | undefined)?.created;
          return Array.isArray(created) && created.length > 0;
        });
      } catch (err) {
        logger?.warn?.(`host adapter: sessionProjections.worktree 失败: ${errorMessage(err)}`);
        return undefined;
      }
    },

    renameSession(sessionId, title) {
      const session = liveSession(sessionId);
      if (session === undefined) return { ok: false, reason: 'not-live' };
      try {
        const accepted = titleService.rename(session, title);
        const acceptedTitle = typeof accepted?.title === 'string' && accepted.title !== ''
          ? accepted.title
          : title;
        logger?.debug?.(`host adapter: renamed session title: ${acceptedTitle}`);
        return { ok: true, title: acceptedTitle };
      } catch (err) {
        return renameFailure(err);
      }
    },

    async archiveSession(sessionId) {
      const registry = registryNow();
      if (registry === undefined) return workspaceUnavailable('archive');
      try {
        await registry.archiveSession(sessionId, { stopActivity: true });
        logger?.debug?.(`host adapter: archived session ${sessionId}`);
        return { ok: true };
      } catch (err) {
        return archiveFailure(err, 'archive', sessionId);
      }
    },

    async unarchiveSession(sessionId) {
      const registry = registryNow();
      if (registry === undefined) return workspaceUnavailable('unarchive');
      try {
        await registry.unarchiveSession(sessionId);
        logger?.debug?.(`host adapter: unarchived session ${sessionId}`);
        return { ok: true };
      } catch (err) {
        return archiveFailure(err, 'unarchive', sessionId);
      }
    },

    archivedSessionIds() {
      return new Set(registryNow()?.archivedSessionIds ?? []);
    },

    pinnedSessionIds() {
      return new Set(registryNow()?.pinnedSessionIds ?? []);
    },

    workspaceList,

    workspaceRegistryAvailable() {
      return registryNow() !== undefined;
    },

    defaultWorkspacePath() {
      const auto = workspaceList().find((workspace) => workspace.title === DEFAULT_WORKSPACE_TITLE);
      if (auto) return auto.path;
      const working = host.workingDirectory;
      if (typeof working?.defaultDirectory === 'string' && working.defaultDirectory !== '') {
        return working.defaultDirectory;
      }
      return undefined;
    },

    sessionDirectory(sessionId) {
      const session = liveSession(sessionId);
      if (session === undefined) return undefined;
      const working = host.workingDirectory;
      if (typeof working?.get === 'function') {
        try {
          const dir = working.get(session);
          if (typeof dir === 'string' && dir !== '') return dir;
        } catch {
          // 服务形态差异 → 走 header
        }
      }
      const header = (session as { header?: { cwd?: unknown } } | null | undefined)?.header;
      return typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined;
    },

    liveJobCount(sessionId) {
      const jobs = optionalService<JobsRegistryLike>(ctx, 'jobs');
      if (jobs === undefined) return 0;
      try {
        return jobs.list(sessionId).filter((job) =>
          job.owner === sessionId && (job.status === 'running' || job.status === 'stopping')).length;
      } catch (err) {
        logger?.debug?.(`host adapter: jobs.list 失败: ${errorMessage(err)}`);
        return 0;
      }
    },

    killLiveJobs(sessionId) {
      const jobs = optionalService<JobsRegistryLike>(ctx, 'jobs');
      if (jobs === undefined) return 0;
      try {
        let stopped = 0;
        for (const job of jobs.list(sessionId)) {
          if (job.owner !== sessionId) continue;
          if (job.status !== 'running' && job.status !== 'stopping') continue;
          if (jobs.kill(job.id, sessionId, '用户执行 /stop') === 'requested') stopped += 1;
        }
        return stopped;
      } catch (err) {
        logger?.debug?.(`host adapter: jobs.kill 失败: ${errorMessage(err)}`);
        return 0;
      }
    },

    worktreesAvailable() {
      try {
        return optionalService<RawWorktreeServiceLike>(ctx, 'worktrees') !== undefined;
      } catch {
        return false;
      }
    },

    teamsAvailable() {
      try {
        return optionalService<RawTeamServiceLike>(ctx, 'agentTeams') !== undefined;
      } catch {
        return false;
      }
    },

    onSessionArchived(handler) {
      (ctx as unknown as {
        on(event: string, handler: (payload: unknown) => void, options?: { global?: boolean }): void;
      }).on('workspace/session-archived', (payload) => {
        const id = (payload as { sessionId?: unknown } | null)?.sessionId;
        if (typeof id === 'string' && id !== '') handler(id);
      }, { global: true });
    },

    onQuestionRequest(handler) {
      questionHandler = handler;
      subscribeQuestion();
    },

    onApprovalRequest(handler) {
      approvalHandler = handler;
      subscribeApproval();
    },

    onSessionEvent(handler) {
      (ctx as unknown as {
        on(
          event: string,
          handler: (
            session: { header?: { id?: unknown } },
            event: { type: string; data: Record<string, unknown> },
          ) => void,
          options?: { global?: boolean },
        ): void;
      }).on('session/event', (session, event) => {
        const id = session?.header?.id;
        if (typeof id === 'string' && id !== '') handler(id, event);
      }, { global: true });
    },

    // ── HostPort: 预设 / 权限 / 模型 / 工作区 / 任务 ──

    defaultAgentPresetId() {
      const raw = optionalService<RawAgentPresetsLike>(ctx, 'agentPresets');
      if (raw === undefined) return undefined;
      return typeof raw.defaultId === 'string' ? raw.defaultId : undefined;
    },

    async listAgentPresets() {
      const raw = optionalService<RawAgentPresetsLike>(ctx, 'agentPresets');
      if (raw === undefined || typeof raw.list !== 'function') return [];
      return raw.list();
    },

    async resolveAgentPreset(id) {
      const raw = optionalService<RawAgentPresetsLike>(ctx, 'agentPresets');
      if (raw === undefined || typeof raw.resolve !== 'function') throw new Error('agentPresets 服务不可用');
      return raw.resolve(id);
    },

    async mountAgentPreset(agentCtx, id) {
      const raw = optionalService<RawAgentPresetsLike>(ctx, 'agentPresets');
      if (raw === undefined || typeof raw.mount !== 'function') throw new Error('agentPresets 服务不可用');
      await raw.mount(agentCtx, id);
    },

    async saveDefaultAgentPreset(id) {
      await settingsUpdate(AGENT_PRESET_SETTINGS_NS, { selectedDefault: id });
    },

    listPermissionPresets() {
      const raw = permissionRaw();
      const catalog = typeof raw.catalog === 'function' ? raw.catalog() : undefined;
      const baseRows = (catalog?.options !== undefined && catalog.options.length > 0) ? catalog.options : (raw.names ?? []).map((name) => {
        const detail = typeof raw.optionOf === 'function' ? raw.optionOf(name) : undefined;
        if (detail === undefined) return { value: name };
        return {
          ...(typeof detail.value === 'string' && detail.value !== '' ? { value: detail.value } : { value: name }),
          ...(typeof detail.name === 'string' ? { name: detail.name } : {}),
          ...(typeof detail.description === 'string' ? { description: detail.description } : {}),
        };
      });
      const rows = baseRows.map((row) => {
        if (typeof row.value !== 'string' || row.value === '' || row.name !== undefined || typeof raw.optionOf !== 'function') return row;
        const detail = raw.optionOf(row.value);
        if (detail === undefined) return row;
        return {
          ...row,
          ...(typeof detail.name === 'string' ? { name: detail.name } : {}),
          ...(row.description === undefined && typeof detail.description === 'string' ? { description: detail.description } : {}),
        };
      });
      const defaultValues = new Set(
        catalog?.defaultOptions?.flatMap((row) => (typeof row.value === 'string' && row.value !== '' ? [row.value] : []))
          ?? (raw.names ?? []).filter((name) => name !== 'auto'),
      );
      const list: PermissionPresetInfo[] = [];
      for (const row of rows) {
        if (typeof row.value !== 'string' || row.value === '') continue;
        list.push({
          value: row.value,
          ...(typeof row.name === 'string' ? { name: row.name } : {}),
          ...(typeof row.description === 'string' ? { description: row.description } : {}),
          defaultable: defaultValues.has(row.value),
        });
      }
      return list;
    },

    defaultPermissionPreset() {
      const raw = permissionRaw();
      const preset = raw.defaultPreset ?? (typeof raw.catalog === 'function' ? raw.catalog()?.defaultPreset : undefined);
      if (typeof preset !== 'string' || preset === '') throw new Error('permissionPresets 默认预设不可用');
      return preset;
    },

    async saveDefaultPermissionPreset(preset) {
      await settingsUpdate(PERMISSION_SETTINGS_NS, { defaultPreset: preset });
    },

    sessionPermissionPreset(sessionId) {
      const raw = permissionRaw();
      if (typeof raw.current !== 'function') throw new Error('permissionPresets 服务不可用');
      return raw.current(sessionOf(sessionId));
    },

    setSessionPermissionPreset(sessionId, preset) {
      const raw = permissionRaw();
      if (typeof raw.set !== 'function') throw new Error('permissionPresets 服务不可用');
      raw.set(sessionOf(sessionId), preset);
    },

    async setSessionTeamEnabled(sessionId, enabled) {
      const raw = optionalService<RawTeamServiceLike>(ctx, 'agentTeams');
      if (raw === undefined) throw new Error('agentTeams 服务不可用');
      const agent = liveAgent(sessionId);
      if (agent === undefined) throw new Error('会话不在线');
      await raw.setEnabled(agent, enabled);
    },

    sessionTeamEnabled(sessionId) {
      const raw = optionalService<RawSessionProjectionsLike>(ctx, 'sessionProjections');
      const session = raw === undefined ? undefined : liveSession(sessionId);
      if (raw === undefined || session === undefined) return undefined;
      try {
        const state = raw.stateOf(session, 'agentTeam') as { enabled?: unknown } | undefined;
        if (state === undefined) return undefined;
        return state.enabled === true;
      } catch {
        return undefined;
      }
    },

    modelSelectionState(sessionId) {
      const raw = optionalService<RawSessionProjectionsLike>(ctx, 'sessionProjections');
      const session = raw === undefined ? undefined : liveSession(sessionId);
      if (raw === undefined || session === undefined) return undefined;
      try {
        return raw.stateOf(session, 'modelSelection') as HostModelSelectionState | undefined;
      } catch {
        return undefined;
      }
    },

    worktreeCreations(sessionId) {
      const raw = optionalService<RawSessionProjectionsLike>(ctx, 'sessionProjections');
      const session = raw === undefined ? undefined : liveSession(sessionId);
      if (raw === undefined || session === undefined) return [];
      try {
        const state = raw.stateOf(session, 'worktree') as { created?: readonly HostWorktreeCreation[] } | undefined;
        return Array.isArray(state?.created) ? state.created : [];
      } catch {
        return [];
      }
    },

    defaultModelSelection() {
      const raw = optionalService<RawAgentDefaultModelLike>(ctx, 'agentDefaultModel');
      if (raw === undefined) throw new Error('agentDefaultModel 服务不可用');
      const selection = raw.currentSelection();
      if (selection === undefined || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
        return undefined;
      }
      return {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort !== undefined ? { reasoningEffort: String(selection.reasoningEffort) } : {}),
      };
    },

    async saveDefaultModelSelection(selection) {
      const raw = optionalService<RawAgentDefaultModelLike>(ctx, 'agentDefaultModel');
      if (raw === undefined) throw new Error('agentDefaultModel 服务不可用');
      await raw.saveSelection(selection);
    },

    listModelProviders(): readonly HostModelProvider[] {
      const raw = optionalService<RawLlmServiceLike>(ctx, 'llm');
      if (raw === undefined) throw new Error('llm 服务不可用');
      return raw.listProviders().flatMap((provider) => (
        typeof provider?.id === 'string' && provider.id !== ''
          ? [{
            id: provider.id,
            ...(typeof provider.name === 'string' ? { name: provider.name } : {}),
          }]
          : []
      ));
    },

    async listProviderModels(providerId): Promise<readonly HostModelEntry[]> {
      const raw = optionalService<RawLlmServiceLike>(ctx, 'llm');
      if (raw === undefined) throw new Error('llm 服务不可用');
      return (await raw.listModels(providerId)).flatMap((model) => (
        typeof model?.id === 'string' && model.id !== ''
          ? [{
            id: model.id,
            ...(typeof model.name === 'string' ? { name: model.name } : {}),
          }]
          : []
      ));
    },

    async modelReasoning(providerId, model) {
      const raw = optionalService<RawLlmServiceLike>(ctx, 'llm');
      if (raw === undefined || typeof raw.resolveModelInfo !== 'function') return undefined;
      const info = await raw.resolveModelInfo(providerId, model);
      const reasoning = info?.reasoning;
      if (reasoning === undefined) return undefined;
      const efforts = Array.isArray(reasoning.efforts)
        ? reasoning.efforts.flatMap((entry) => (
          entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && entry.id !== ''
            ? [{
              id: entry.id,
              ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
              ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
            }]
            : []
        ))
        : undefined;
      return {
        ...(efforts === undefined ? {} : { efforts }),
        ...(typeof reasoning.defaultEffort === 'string' ? { defaultEffort: reasoning.defaultEffort } : {}),
      } satisfies HostReasoningInfo;
    },

    async translateSessionReferences(sessionId, text) {
      const refIds = collectSessionRefIds(text);
      if (refIds.length === 0) return text;
      const resolver = sessionReferenceResolverOf(ctx);
      if (resolver === undefined) return text;
      const agent = liveAgent(sessionId);
      if (agent === undefined) return text;
      try {
        const candidates = await resolver.remoteExportCandidates(agent, '', new AbortController().signal);
        return applySessionMentions(text, mentionMapFor(candidates ?? [], refIds));
      } catch (err) {
        logger?.warn?.(`host adapter: 会话引用翻译失败: ${errorMessage(err)}`);
        return text;
      }
    },

    sessionReferencesAvailable() {
      return sessionReferenceResolverOf(ctx) !== undefined;
    },

    busySubmitMode() {
      try {
        const service = optionalService<{ describe?: () => readonly unknown[] }>(ctx, 'settings');
        const entries = service?.describe?.() ?? [];
        for (const raw of entries) {
          const entry = raw as { ns?: unknown; value?: unknown };
          if (entry.ns !== 'ui-conversation') continue;
          const value = entry.value as Record<string, unknown> | undefined;
          return value?.busyEnter === 'steer' ? 'steer' : 'queue';
        }
        return 'queue';
      } catch (err) {
        logger?.debug?.(`host adapter: busyEnter 读取失败: ${errorMessage(err)}`);
        return 'queue';
      }
    },

    queueMutationAvailable() {
      try {
        return typeof optionalSessionController(ctx)?.updateQueue === 'function';
      } catch (err) {
        logger?.debug?.(`host adapter: sessionController 探测失败: ${errorMessage(err)}`);
        return false;
      }
    },

    async steerQueuedPrompt(sessionId, itemId): Promise<QueueSteerOutcome> {
      const outcome = await updateQueueAction(sessionId, itemId, { kind: 'steer' });
      if (outcome.ok) return { ok: true };
      if (outcome.code === 'session/queue-item-not-found') return { ok: false, reason: 'not-found' };
      if (outcome.code === 'session/steer-unavailable') return { ok: false, reason: 'steer-unavailable' };
      if (outcome.message !== undefined) {
        logger?.warn?.(`host adapter: sessionController.updateQueue(steer) 失败: ${outcome.message}`);
      }
      return {
        ok: false,
        reason: 'failed',
        ...(outcome.message === undefined ? {} : { message: outcome.message }),
      };
    },

    async removeQueuedPrompt(sessionId, itemId): Promise<QueueRemoveOutcome> {
      const outcome = await updateQueueAction(sessionId, itemId, { kind: 'remove' });
      if (outcome.ok) return { ok: true };
      if (outcome.code === 'session/queue-item-not-found') return { ok: false, reason: 'not-found' };
      if (outcome.message !== undefined) {
        logger?.warn?.(`host adapter: sessionController.updateQueue(remove) 失败: ${outcome.message}`);
      }
      return {
        ok: false,
        reason: 'failed',
        ...(outcome.message === undefined ? {} : { message: outcome.message }),
      };
    },

    async headOf(directory) {
      const subprocess = optionalService<SubprocessLike>(ctx, 'subprocess');
      if (subprocess === undefined) return undefined;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), HEAD_TIMEOUT_MS);
      try {
        const git = await subprocess.resolveExecutable('git', undefined, controller.signal);
        const commit = await gitStdout(subprocess, git, directory, ['rev-parse', '--verify', 'HEAD^{commit}'], controller.signal);
        if (commit === undefined) return undefined;
        const branch = await gitStdout(subprocess, git, directory, ['symbolic-ref', '-q', '--short', 'HEAD'], controller.signal);
        return { commit, ...(branch === undefined ? {} : { branch }) };
      } catch (err) {
        logger?.debug?.(`host adapter: headOf 失败: ${errorMessage(err)}`);
        return undefined;
      } finally {
        clearTimeout(timer);
      }
    },

    async createWorktree(sessionId, request, signal, onPhase) {
      const raw = optionalService<RawWorktreeServiceLike>(ctx, 'worktrees');
      if (raw === undefined) throw new Error('worktrees 服务不可用');
      const agent = liveAgent(sessionId);
      if (agent === undefined) throw new Error('会话不在线');
      return raw.create(agent, request, signal, onPhase);
    },

    async restoreWorktree(sessionId, request, signal) {
      const raw = optionalService<RawWorktreeServiceLike>(ctx, 'worktrees');
      if (raw === undefined) throw new Error('worktrees 服务不可用');
      const agent = liveAgent(sessionId);
      if (agent === undefined) throw new Error('会话不在线');
      return raw.restore(agent, request, signal);
    },

    presentToolResult(sessionId, name, rawArgs, data) {
      const registry = optionalService<ToolPresentationRegistry>(ctx, 'tools');
      if (registry === undefined) return undefined;
      const agent = liveAgent(sessionId);
      if (agent === undefined) return undefined;
      try {
        const tool = registry.get(name, agent);
        if (tool?.presentResult === undefined) return undefined;
        const payload = data as {
          message?: { content?: Array<{ type?: string; content?: unknown; isError?: boolean }> };
          meta?: unknown;
        };
        const block = payload?.message?.content?.[0];
        if (block?.type !== 'tool-result') return undefined;
        const content = block?.content ?? [];
        return tool.presentResult(JSON.parse(rawArgs), {
          content,
          isError: block?.isError === true,
          ...(payload.meta !== undefined ? { meta: payload.meta } : {}),
        }) as HostToolResultView | undefined;
      } catch {
        return undefined;
      }
    },

    hasHostCommand(sessionId, name) {
      const raw = optionalService<RawCommandsRegistryLike>(ctx, 'commands');
      const agent = liveAgent(sessionId);
      if (raw === undefined || agent === undefined) return false;
      try {
        return raw.find(agent, name) !== undefined;
      } catch {
        return false;
      }
    },

    async executeHostCommand(sessionId, line, attachments, signal) {
      const raw = optionalService<RawCommandsRegistryLike>(ctx, 'commands');
      const agent = liveAgent(sessionId);
      if (raw === undefined || agent === undefined) return undefined;
      const executed = await raw.execute(agent, line, attachments, signal);
      return executed as HostCommandExecution | undefined;
    },
  };
}

function renameFailure(err: unknown): SessionRenameOutcome {
  const name = err instanceof Error ? err.name : '';
  const message = errorMessage(err);
  if (name === 'SessionTitleInvalidError') return { ok: false, reason: 'invalid', message };
  if (/not\s+(?:live|active|open)|disposed|closed/i.test(message)) {
    return { ok: false, reason: 'not-live', message };
  }
  return { ok: false, reason: 'failed', message };
}

function workspaceUnavailable(verb: 'archive' | 'unarchive'): SessionArchiveOutcome {
  const action = verb === 'archive' ? '归档' : '取消归档';
  return { ok: false, reason: 'unavailable', message: `当前部署不支持${action}` };
}

function archiveFailure(
  err: unknown,
  verb: 'archive' | 'unarchive',
  sessionId: string,
): SessionArchiveOutcome {
  const message = errorMessage(err);
  const name = err instanceof Error ? err.name : '';
  if (name === 'WorkspaceUnknownSessionError') {
    return { ok: false, reason: 'not-found', message: `宿主找不到会话 ${sessionId}（可能已被删除）` };
  }
  if (name === 'WorkspaceActiveSessionError') {
    return { ok: false, reason: 'busy', message: `会话仍在运行: ${message}` };
  }
  return { ok: false, reason: 'failed', message: `${verb === 'archive' ? '归档' : '取消归档'}失败: ${message}` };
}
