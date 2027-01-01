import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { extractShortIdReferences, formatShortId, replaceShortIdReferences, resolveShortId, shortIdCandidate, shortIdHasPrefix, } from "./short-id.js";
import { createEventImagePreparer } from "./image-source.js";
import { optionalService } from "./optional-service.js";
import { createHostModelPort } from "./model.js";
import { errorMessage } from "../errors.js";
/** 现查跨会话引用服务；服务在但形状不对按缺失处理 */
function sessionReferenceResolverOf(ctx) {
    const resolver = optionalService(ctx, 'sessionReferenceResolver');
    return resolver !== undefined && typeof resolver.remoteExportCandidates === 'function'
        ? resolver
        : undefined;
}
function scheduleReasonFromCode(code) {
    if (code === 'schedule_not_found')
        return 'not-found';
    if (code === 'schedule_conflict')
        return 'conflict';
    if (code === 'schedule_execution_pending')
        return 'pending';
    if (code === 'schedule/target-archived')
        return 'archived';
    if (code === 'schedule/input-invalid')
        return 'invalid';
    return undefined;
}
function scheduleErrorReason(err) {
    const failure = err;
    if (failure?.name === 'ScheduleInputError')
        return 'invalid';
    const code = typeof failure?.details?.code === 'string' ? failure.details.code : failure?.code;
    return scheduleReasonFromCode(code) ?? 'failed';
}
const SCHEDULE_HOST_ID_PREFIX = 'schedule-';
/** 宿主任务 id 只在适配层去掉自身格式，再交给功能层的短 id 定义转换。 */
function scheduleShortId(hostId) {
    const body = hostId.startsWith(SCHEDULE_HOST_ID_PREFIX)
        ? hostId.slice(SCHEDULE_HOST_ID_PREFIX.length)
        : hostId;
    if (body === '')
        return undefined;
    return formatShortId('schedule', body);
}
function scheduleTaskFrom(raw) {
    if (typeof raw.id !== 'string' || raw.id === '')
        return undefined;
    const id = scheduleShortId(raw.id);
    if (id === undefined)
        return undefined;
    const status = raw.status === 'paused' || raw.status === 'ended' ? raw.status : 'active';
    const targetKind = raw.target?.kind === 'new' || raw.target?.kind === 'new_once'
        ? raw.target.kind
        : 'session';
    const deliveredAt = raw.lastDelivery?.deliveredAt;
    return {
        id,
        title: typeof raw.title === 'string' ? raw.title : '',
        status,
        targetKind,
        ...(typeof raw.scheduledAt === 'string' ? { scheduledAt: raw.scheduledAt } : {}),
        ...(raw.executionActive === true ? { executionActive: true } : {}),
        ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
        ...(typeof deliveredAt === 'string' ? { lastDeliveryAt: deliveredAt } : {}),
    };
}
/** 读 HEAD 的超时：本机 git 毫秒级返回，挂住说明目录不可用 */
const HEAD_TIMEOUT_MS = 5_000;
/**
 * 在 `cwd` 里跑只读 git 命令并返回裁剪后的 stdout；不套沙箱包装（策略约束的是写）。
 * 失败、非零退出或输出为空都返回 undefined，由调用方降级。
 */
async function gitStdout(subprocess, git, cwd, args, signal) {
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
        if (exitCode !== 0)
            return undefined;
        const text = child.collected.stdout.readFrom(0).text.trim();
        return text === '' ? undefined : text;
    }
    finally {
        child.terminate();
        await child.waitForExit().catch(() => undefined);
    }
}
const observationDispose = Symbol.dispose;
/**
 * 工作树创建记录：宿主 `dsh-experimental-worktree` 在建树成功后写入的持久化插件记录。
 * 这是 `worktree` 投影的唯一来源，也是不经过投影引擎的原始事实。
 */
const WORKTREE_CREATED_RECORD = 'plugin:worktree/created';
const WORKTREE_CREATED_FIELDS = ['path', 'branch', 'baseCommit', 'repositoryRoot'];
/**
 * 与宿主 `createdWorktreeSchema` 同口径：四个字段都是非空字符串，且没有多余字段。
 * 宿主的投影 fold 遇到不合格的负载会整条跳过，这里同样不放行。
 */
function isCreatedWorktreePayload(data) {
    if (data === null || typeof data !== 'object' || Array.isArray(data))
        return false;
    const record = data;
    if (Object.keys(record).length !== WORKTREE_CREATED_FIELDS.length)
        return false;
    return WORKTREE_CREATED_FIELDS.every((field) => {
        const value = record[field];
        return typeof value === 'string' && value.length > 0;
    });
}
/**
 * 原始事件层面的独立判定：日志里有任一有效的建树记录即为 true，否则 false。
 * 与宿主 wire 视图 `worktree.length > 0` 等价（含 fork 继承前缀里的记录）。
 */
function hasCreatedWorktreeRecord(events) {
    for (const raw of events) {
        const event = raw;
        if (event?.ignorable !== true || event.type !== WORKTREE_CREATED_RECORD)
            continue;
        if (isCreatedWorktreePayload(event.data))
            return true;
    }
    return false;
}
function hostSessionFrom(record, hints) {
    const raw = record;
    const header = raw?.header;
    if (!header || typeof header !== 'object')
        return undefined;
    const id = header['id'];
    if (typeof id !== 'string' || id === '')
        return undefined;
    const createdAt = typeof header['createdAt'] === 'number' ? header['createdAt'] : 0;
    const title = hints.titles.get(id);
    const worktree = hints.worktrees.get(id);
    const info = {
        id,
        createdAt,
        updatedAt: hints.recency.get(id) ?? createdAt,
        isSeeded: header['isSeeded'] === true,
        live: raw?.live === true,
        blank: hints.blank.has(id),
        ...(title === undefined ? {} : { title }),
        ...(worktree === undefined ? {} : { worktree }),
        ...(typeof header['cwd'] === 'string' ? { cwd: header['cwd'] } : {}),
        ...(typeof header['parentSession'] === 'string' ? { parentSession: header['parentSession'] } : {}),
        ...(header['origin'] === 'subagent' ? { origin: 'subagent' } : {}),
    };
    return info;
}
function collectTitles(results, sink) {
    for (const result of results) {
        const item = result;
        if (item?.status !== 'fulfilled')
            continue;
        const id = typeof item.sessionId === 'string' ? item.sessionId : undefined;
        const title = item.value?.title?.title;
        if (id !== undefined && typeof title === 'string' && title !== '')
            sink.set(id, title);
    }
}
/**
 * 摘要与 Web 侧栏同源，是零 I/O 缓存的快路径；投影缺席属正常状态，由列表命令按页读权威原始日志补读。
 * sessionController 缺失（非 web 组合包）或 list() 抛错时返回空表（抛错记 warn）；
 * 字段形状不符属宿主契约漂移，记 warn 并按未知处理，不采信不猜值。
 */
async function sessionListMeta(controller, logger) {
    const hints = {
        recency: new Map(),
        blank: new Set(),
        titles: new Map(),
        worktrees: new Map(),
    };
    if (typeof controller?.list !== 'function')
        return hints;
    const shapeAnomalies = [];
    try {
        const result = await controller.list({});
        for (const item of result?.items ?? []) {
            const raw = item;
            if (raw === null || typeof raw.sessionId !== 'string')
                continue;
            const id = raw.sessionId;
            if (typeof raw.updatedAt === 'number')
                hints.recency.set(id, raw.updatedAt);
            if (raw.blank === true)
                hints.blank.add(id);
            const projections = raw.projections;
            const values = projections === undefined || projections === null
                ? undefined
                : projections.values;
            if (values !== undefined && (values === null || typeof values !== 'object' || Array.isArray(values))) {
                shapeAnomalies.push(`${id}.projections.values(${values === null ? 'null' : typeof values})`);
                continue;
            }
            const cell = (values ?? {});
            const title = cell.title;
            if (typeof title === 'string' && title !== '')
                hints.titles.set(id, title);
            else if (title !== undefined && title !== null && typeof title !== 'string') {
                shapeAnomalies.push(`${id}.title(${typeof title})`);
            }
            const worktree = cell.worktree;
            if (Array.isArray(worktree))
                hints.worktrees.set(id, worktree.length > 0);
            else if (worktree !== undefined) {
                shapeAnomalies.push(`${id}.worktree(${worktree === null ? 'null' : typeof worktree})`);
            }
        }
    }
    catch (err) {
        logger?.warn?.(`host adapter: sessionController.list 失败，整页改用日志补读标题与工作树，活跃时间回退成创建时间: ${errorMessage(err)}`);
    }
    if (shapeAnomalies.length > 0) {
        logger?.warn?.(`host adapter: sessionController.list 摘要投影形状不符（宿主契约漂移），按未知处理并读权威日志: ${shapeAnomalies.join(', ')}`);
    }
    return hints;
}
/**
 * 读可选的 sessionController（只有 web 组合包提供）。
 * 走 `ctx.get` 而不是属性读取：不在 inject 里时 Cordis 代理在属性访问处直接抛错。
 */
function optionalSessionController(ctx) {
    return optionalService(ctx, 'sessionController');
}
/**
 * 读必需的 workspaceRegistry（由 inject 保证存在）；形状不完整说明宿主契约不符，
 * 直接报错，不假装工作区为空而让会话落到「未分组」。
 */
function requiredWorkspaceRegistry(ctx) {
    const registry = optionalService(ctx, 'workspaceRegistry');
    if (registry === null || typeof registry !== 'object')
        throw new Error('workspaceRegistry 服务不可用');
    if (typeof registry.list !== 'function' || typeof registry.environments?.mainDirectory !== 'function') {
        throw new Error('workspaceRegistry 服务不完整');
    }
    return registry;
}
const COMMAND_CLIP = 500;
/**
 * 从 session log 按 callId 找回被 gate 的命令（审批请求不重复携带 arguments）。
 * 宿主 live session 可能不存在，拿不到只表示无法回显命令原文，不影响审批继续。
 */
async function approvalCommandOf(request) {
    if (request.callId === undefined)
        return undefined;
    let events;
    try {
        events = await request.agent?.session?.readEvents?.() ?? [];
    }
    catch {
        return undefined;
    }
    if (!Array.isArray(events))
        return undefined;
    for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i];
        if (!event || event.type !== 'tool/call')
            continue;
        const data = event.data;
        if (String(data?.callId) !== String(request.callId))
            continue;
        const raw = data?.arguments;
        if (typeof raw !== 'string')
            return undefined;
        try {
            const parsed = JSON.parse(raw);
            if (parsed !== null && typeof parsed === 'object' && 'command' in parsed) {
                const command = parsed.command;
                if (typeof command === 'string')
                    return command;
            }
        }
        catch {
        }
        return raw.length <= COMMAND_CLIP ? raw : `${raw.slice(0, COMMAND_CLIP)}…`;
    }
    return undefined;
}
function normalizeQuestionRequest(raw) {
    const request = (raw ?? {});
    const sessionId = request.agent?.id;
    return {
        questions: (Array.isArray(request.questions) ? request.questions : []),
        ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
    };
}
async function normalizeApprovalRequest(raw) {
    const request = (raw ?? {});
    const sessionId = request.agent?.id;
    const command = await approvalCommandOf(request);
    return {
        toolName: typeof request.toolName === 'string' ? request.toolName : '',
        ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
        ...(typeof request.callId === 'string' ? { callId: request.callId } : {}),
        ...(command === undefined ? {} : { command }),
        ...(typeof request.reason === 'string' ? { reason: request.reason } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
    };
}
export function createHostAdapter(ctx, logger) {
    const host = ctx;
    const persistence = host.sessionPersistence;
    const query = host.sessionQuery;
    const titleService = host.sessionTitle;
    const registryNow = () => requiredWorkspaceRegistry(ctx);
    // 宿主自己的 id 格式只在此处出现；短 id 的格式与匹配规则由短 id 模块统一决定。
    const sessionShortId = (hostId) => (formatShortId('session', hostId.replace(/^session-/, '')));
    const workspaceShortId = (hostId) => (formatShortId('workspace', hostId));
    const sessionHostsByShort = new Map();
    const sessionShortByHost = new Map();
    const workspaceHostsByShort = new Map();
    const workspaceShortByHost = new Map();
    const registerId = (hostId, shortOf, byShort, shortByHost) => {
        if (typeof hostId !== 'string' || hostId === '')
            return undefined;
        if (shortIdHasPrefix('session', hostId) || shortIdHasPrefix('workspace', hostId))
            return undefined;
        const existing = shortByHost.get(hostId);
        if (existing !== undefined)
            return existing;
        const short = shortOf(hostId);
        shortByHost.set(hostId, short);
        let hosts = byShort.get(short);
        if (hosts === undefined) {
            hosts = new Set();
            byShort.set(short, hosts);
        }
        hosts.add(hostId);
        return short;
    };
    const registerSessionHost = (hostId) => (registerId(hostId, sessionShortId, sessionHostsByShort, sessionShortByHost));
    const registerWorkspaceHost = (hostId) => (registerId(hostId, workspaceShortId, workspaceHostsByShort, workspaceShortByHost));
    const uniqueHost = (short, byShort) => {
        const hosts = byShort.get(short);
        return hosts !== undefined && hosts.size === 1 ? [...hosts][0] : undefined;
    };
    /** 宿主侧旧输入（未带短 id 前缀）仍按宿主 id 接受；短 id 必须已登记且唯一。 */
    const sessionHostSync = (sessionId) => {
        const key = sessionId.trim().toLowerCase();
        if (shortIdHasPrefix('session', key)) {
            const found = uniqueHost(key, sessionHostsByShort);
            if (found !== undefined)
                return found;
            // 端口方法同步返回，未登记时只能同步扫一遍已在内存里的 live agent 与工作区引用。
            try {
                const rawAgents = optionalService(ctx, 'agents');
                for (const raw of rawAgents?.list?.() ?? [])
                    registerRawAgent(raw);
            }
            catch {
            }
            try {
                const registry = registryNow();
                for (const workspace of registry.list()) {
                    registerWorkspaceHost(workspace.id);
                    for (const id of workspace.sessionIds ?? [])
                        registerSessionHost(id);
                }
            }
            catch {
            }
            return uniqueHost(key, sessionHostsByShort);
        }
        if (sessionShortByHost.has(sessionId))
            return sessionId;
        return registerSessionHost(sessionId) === undefined ? undefined : sessionId;
    };
    const registerRawAgent = (raw) => {
        if (raw === null || typeof raw !== 'object')
            return;
        const record = raw;
        registerSessionHost(record.session?.header?.id ?? record.session?.id ?? record.id);
        registerSessionHost(record.session?.header?.parentSession);
    };
    const refreshSessionHosts = async () => {
        try {
            const rawAgents = optionalService(ctx, 'agents');
            for (const raw of rawAgents?.list?.() ?? [])
                registerRawAgent(raw);
        }
        catch {
        }
        try {
            const registry = registryNow();
            for (const workspace of registry.list()) {
                registerWorkspaceHost(workspace.id);
                for (const sessionId of workspace.sessionIds ?? [])
                    registerSessionHost(sessionId);
            }
            for (const sessionId of registry.archivedSessionIds ?? [])
                registerSessionHost(sessionId);
            for (const sessionId of registry.pinnedSessionIds ?? [])
                registerSessionHost(sessionId);
        }
        catch {
        }
        try {
            for (const record of await query.listSessions()) {
                const header = record?.header;
                registerSessionHost(header?.id);
                registerSessionHost(header?.parentSession);
            }
        }
        catch {
        }
    };
    const sessionHost = async (sessionId) => {
        const known = sessionHostSync(sessionId);
        if (known !== undefined)
            return known;
        if (!shortIdHasPrefix('session', sessionId))
            return undefined;
        await refreshSessionHosts();
        return sessionHostSync(sessionId);
    };
    const sessionInfoShort = (info) => {
        const id = registerSessionHost(info.id) ?? info.id;
        const parent = info.parentSession === undefined ? undefined : registerSessionHost(info.parentSession);
        return {
            ...info,
            id,
            ...(parent === undefined ? {} : { parentSession: parent }),
            ...(info.parentSession !== undefined && parent === undefined ? { parentSession: info.parentSession } : {}),
        };
    };
    const shortRequest = (request) => {
        const id = request.sessionId;
        if (typeof id !== 'string' || id === '')
            return request;
        return { ...request, sessionId: registerSessionHost(id) ?? id };
    };
    const agentViews = new WeakMap();
    const rawAgents = new WeakMap();
    const wrapAgent = (raw) => {
        if (raw === null || typeof raw !== 'object')
            return raw;
        const cached = agentViews.get(raw);
        if (cached !== undefined)
            return cached;
        registerRawAgent(raw);
        const record = raw;
        const rawSession = record.session;
        let sessionView = rawSession;
        if (rawSession !== undefined && rawSession !== null && typeof rawSession === 'object') {
            sessionView = new Proxy(rawSession, {
                get(target, property) {
                    const value = Reflect.get(target, property, target);
                    if (property === 'id') {
                        const id = target.id ?? target.header?.id;
                        return typeof id === 'string' ? (registerSessionHost(id) ?? id) : value;
                    }
                    if (property === 'header') {
                        const header = target.header;
                        if (header === undefined || header === null || typeof header !== 'object')
                            return header;
                        return new Proxy(header, {
                            get(headerTarget, headerProperty) {
                                const headerValue = Reflect.get(headerTarget, headerProperty, headerTarget);
                                if ((headerProperty === 'id' || headerProperty === 'parentSession') && typeof headerValue === 'string') {
                                    return registerSessionHost(headerValue) ?? headerValue;
                                }
                                return headerValue;
                            },
                        });
                    }
                    return typeof value === 'function' ? value.bind(target) : value;
                },
            });
        }
        const view = new Proxy(raw, {
            get(target, property) {
                if (property === 'id') {
                    const id = target.id;
                    return typeof id === 'string' ? (registerSessionHost(id) ?? id) : id;
                }
                if (property === 'session')
                    return sessionView;
                const value = Reflect.get(target, property, target);
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });
        agentViews.set(raw, view);
        rawAgents.set(view, raw);
        return view;
    };
    const wrapHandle = (handle) => ({
        agent: wrapAgent(handle.agent),
        dispose: typeof handle.dispose === 'function' ? () => handle.dispose() : async () => { },
    });
    /** 拿不到活 agent 就不假装有会话 */
    const liveAgent = (sessionId) => {
        const hostSessionId = sessionHostSync(sessionId);
        if (hostSessionId === undefined)
            return undefined;
        try {
            const raw = optionalService(ctx, 'agents')?.get(hostSessionId);
            registerRawAgent(raw);
            return raw;
        }
        catch {
            return undefined;
        }
    };
    const liveSession = (sessionId) => liveAgent(sessionId)?.session;
    const workspaceView = (workspace) => {
        registerWorkspaceHost(workspace.id);
        for (const sessionId of workspace.sessionIds ?? [])
            registerSessionHost(sessionId);
        return {
            get id() { return registerWorkspaceHost(workspace.id) ?? workspace.id; },
            get defaultEnvironmentId() { return workspace.defaultEnvironmentId; },
            get title() { return workspace.title; },
            get sessionIds() { return workspace.sessionIds?.map((id) => registerSessionHost(id) ?? id); },
            attachSession: async (sessionId) => {
                const hostSessionId = await sessionHost(sessionId);
                if (hostSessionId === undefined)
                    return;
                await workspace.attachSession(hostSessionId);
            },
        };
    };
    const wrappedWorkspaceRegistry = () => {
        const raw = registryNow();
        const rawWorkspaces = () => {
            const list = raw.list();
            for (const workspace of list) {
                registerWorkspaceHost(workspace.id);
                for (const sessionId of workspace.sessionIds ?? [])
                    registerSessionHost(sessionId);
            }
            return list;
        };
        return {
            create: async (path, title) => workspaceView(await raw.create(path, title)),
            list: () => rawWorkspaces().map(workspaceView),
            environments: raw.environments,
            resolveBySession: (sessionId) => {
                const hostSessionId = sessionHostSync(sessionId);
                if (hostSessionId === undefined)
                    return undefined;
                const workspace = raw.resolveBySession(hostSessionId);
                return workspace === undefined ? undefined : workspaceView(workspace);
            },
            get archivedSessionIds() {
                return raw.archivedSessionIds.map((id) => registerSessionHost(id) ?? id);
            },
            get pinnedSessionIds() {
                return raw.pinnedSessionIds.map((id) => registerSessionHost(id) ?? id);
            },
            archiveSession: async (sessionId, options) => {
                const hostSessionId = await sessionHost(sessionId);
                if (hostSessionId === undefined)
                    throw new Error('session/not-found');
                await raw.archiveSession(hostSessionId, options);
            },
            unarchiveSession: async (sessionId) => {
                const hostSessionId = await sessionHost(sessionId);
                if (hostSessionId === undefined)
                    throw new Error('session/not-found');
                await raw.unarchiveSession(hostSessionId);
            },
        };
    };
    let wrappedAgentRegistry;
    const wrappedAgents = () => {
        if (wrappedAgentRegistry !== undefined)
            return wrappedAgentRegistry;
        const rawRegistry = () => optionalService(ctx, 'agents');
        wrappedAgentRegistry = {
            get: (sessionId) => {
                const hostSessionId = sessionHostSync(sessionId);
                if (hostSessionId === undefined)
                    return undefined;
                const raw = rawRegistry()?.get(hostSessionId);
                return raw === undefined ? undefined : wrapAgent(raw);
            },
            list: () => {
                try {
                    return (rawRegistry()?.list() ?? []).map(wrapAgent);
                }
                catch {
                    return [];
                }
            },
            resume: async (options) => {
                const hostSessionId = await sessionHost(options.resumeSessionId);
                if (hostSessionId === undefined)
                    throw new Error('session not found');
                const registry = rawRegistry();
                if (registry === undefined)
                    throw new Error('agents service unavailable');
                const handle = await registry.resume({ ...options, resumeSessionId: hostSessionId });
                registerRawAgent(handle.agent);
                return wrapHandle(handle);
            },
            create: async (options) => {
                const hostSessionId = sessionHostSync(options.sessionId) ?? await sessionHost(options.sessionId);
                if (hostSessionId === undefined)
                    throw new Error('session not found');
                const registry = rawRegistry();
                if (registry === undefined)
                    throw new Error('agents service unavailable');
                const meta = options.meta === undefined ? undefined : {
                    ...options.meta,
                    ...(options.meta.parentSession === undefined
                        ? {}
                        : { parentSession: sessionHostSync(options.meta.parentSession) ?? options.meta.parentSession }),
                };
                const handle = await registry.create({
                    ...options,
                    sessionId: hostSessionId,
                    ...(meta === undefined ? {} : { meta }),
                });
                registerRawAgent(handle.agent);
                return wrapHandle(handle);
            },
        };
        return wrappedAgentRegistry;
    };
    /** 在事件进入功能层前由宿主层读完图片字节；功能层只认准备好的 blob */
    const prepareEvent = (event) => {
        const attachments = ctx.attachments;
        return createEventImagePreparer(attachments, logger)(event);
    };
    /**
     * 单会话是否建过工作树：`worktree` 投影是快路径（缺席不 warn；形状不符或读取失败记 warn），
     * 两种情况都改读原始日志直接折 `plugin:worktree/created`——不经过投影引擎，引擎缺失时仍能给出结论；
     * 两条路都拿不到返回 undefined。
     */
    const readSessionWorktree = async (sessionId) => {
        if (typeof query.observeSession === 'function') {
            let observation;
            try {
                observation = await query.observeSession(sessionId, { projectionMode: 'all' });
                const created = observation.projections?.values?.worktree;
                if (Array.isArray(created))
                    return created.length > 0;
                if (created !== undefined) {
                    logger?.warn?.(`host adapter: worktree 投影形状不符（期望数组，实际 ${created === null ? 'null' : typeof created}），按未知处理并读权威日志: ${sessionId}`);
                }
            }
            catch (err) {
                logger?.warn?.(`host adapter: sessionProjections.worktree 失败，改读原始日志记录: ${errorMessage(err)}`);
            }
            finally {
                if (observation !== undefined && observationDispose !== undefined) {
                    const dispose = observation[observationDispose];
                    if (typeof dispose === 'function')
                        dispose.call(observation);
                }
            }
        }
        if (typeof query.readSession !== 'function')
            return undefined;
        try {
            const snapshot = await query.readSession(sessionId);
            const events = snapshot?.events;
            if (!Array.isArray(events))
                return undefined;
            return hasCreatedWorktreeRecord(events);
        }
        catch (err) {
            logger?.warn?.(`host adapter: 读原始日志判定工作树失败: ${errorMessage(err)}`);
            return undefined;
        }
    };
    const scheduleService = () => {
        let raw;
        try {
            raw = optionalService(ctx, 'schedule');
        }
        catch (err) {
            logger?.debug?.(`host adapter: schedule 探测失败: ${errorMessage(err)}`);
            return undefined;
        }
        if (raw === undefined
            || typeof raw.catalog !== 'function'
            || typeof raw.edit !== 'function'
            || typeof raw.run !== 'function'
            || typeof raw.deleteInactive !== 'function')
            return undefined;
        return raw;
    };
    // 现读而不是建表时定死：forge 组合包可能在插件 apply 之后才注册 worktrees
    const capabilities = () => [
        'sessionEvents(sessionId)',
        'sessionPersistence.stat',
        ...(optionalService(ctx, 'jobs') === undefined ? [] : ['jobs']),
        'workspaceRegistry',
        ...(optionalService(ctx, 'worktrees') === undefined ? [] : ['worktrees']),
        ...(optionalService(ctx, 'agentTeams') === undefined ? [] : ['agentTeams']),
        ...(typeof optionalSessionController(ctx)?.updateQueue === 'function' ? ['sessionController.updateQueue'] : []),
        ...(scheduleService() === undefined ? [] : ['schedule']),
        'sessionQuery',
        'sessionTitle.rename',
    ];
    /** 调宿主 updateQueue 并归一错误码；各动作自行映射 reason（删除没有 steer-unavailable 这一档）。 */
    const updateQueueAction = async (sessionId, itemId, action) => {
        const current = optionalSessionController(ctx);
        if (typeof current?.updateQueue !== 'function')
            return { ok: false };
        try {
            const result = await current.updateQueue({ sessionId, itemId, action });
            if (result?.accepted === false)
                return { ok: false };
            return { ok: true };
        }
        catch (err) {
            const code = err?.code;
            return {
                ok: false,
                ...(typeof code === 'string' ? { code } : {}),
                message: errorMessage(err),
            };
        }
    };
    const workspaceList = () => {
        const registry = registryNow();
        try {
            return registry.list().flatMap((workspace) => {
                if (typeof workspace?.id !== 'string' || typeof workspace.defaultEnvironmentId !== 'string'
                    || workspace.defaultEnvironmentId === '')
                    return [];
                let dir;
                try {
                    dir = registry.environments.mainDirectory(workspace.defaultEnvironmentId);
                }
                catch (err) {
                    logger?.warn?.(`host adapter: workspace ${workspace.id} 主目录不可用: ${errorMessage(err)}`);
                    return [];
                }
                if (typeof dir !== 'string' || dir === '')
                    return [];
                const sessionIds = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [];
                const title = typeof workspace.title === 'string' && workspace.title.trim() !== ''
                    ? workspace.title
                    : basename(dir);
                return [{
                        id: registerWorkspaceHost(workspace.id) ?? workspace.id,
                        title,
                        path: dir,
                        sessionIds: sessionIds.map((id) => registerSessionHost(id) ?? id),
                    }];
            });
        }
        catch (err) {
            logger?.warn?.(`host adapter: workspaceRegistry.list 失败: ${errorMessage(err)}`);
            return [];
        }
    };
    const readSessions = async () => {
        try {
            const [records, hints] = await Promise.all([
                query.listSessions(),
                sessionListMeta(optionalSessionController(ctx), logger),
            ]);
            const sessions = records
                .map((record) => hostSessionFrom(record, hints))
                .filter((info) => info !== undefined);
            for (const info of sessions) {
                registerSessionHost(info.id);
                registerSessionHost(info.parentSession);
            }
            return sessions.map(sessionInfoShort);
        }
        catch (err) {
            logger?.warn?.(`host adapter: sessionQuery.listSessions 失败: ${errorMessage(err)}`);
            return [];
        }
    };
    const visibleSessions = (sessions, currentId) => sessions.filter((session) => {
        if (session.origin === 'subagent')
            return false;
        if (!session.live && session.cwd === undefined)
            return false;
        return !session.blank || session.id === currentId;
    });
    const resolveSessionTarget = async (raw, options) => {
        const sessions = visibleSessions(await readSessions(), options?.current);
        const resolved = resolveShortId('session', sessions.map((session) => session.id), raw);
        if (resolved.ok)
            return { ok: true, id: resolved.id };
        const candidate = shortIdCandidate('session', raw);
        if (candidate !== undefined) {
            const accept = options?.acceptUnlisted === 'any'
                || (options?.acceptUnlisted === 'live' && liveAgent(candidate) !== undefined);
            if (accept)
                return { ok: true, id: candidate };
        }
        return {
            ok: false,
            reason: resolved.reason,
            input: resolved.input,
            ...(resolved.count === undefined ? {} : { count: resolved.count }),
        };
    };
    const isWorkspaceTarget = (raw) => shortIdHasPrefix('workspace', raw);
    const resolveWorkspaceTarget = (raw) => {
        const workspaces = workspaceList().filter((workspace) => workspace.path !== '');
        const resolved = resolveShortId('workspace', workspaces.map((workspace) => workspace.id), raw);
        if (resolved.ok) {
            const workspace = workspaces.find((item) => item.id === resolved.id);
            if (workspace !== undefined)
                return { ok: true, workspace };
            return { ok: false, reason: 'not-found', input: raw };
        }
        const matches = resolved.reason === 'ambiguous'
            ? workspaces.map((workspace) => workspace.id).filter((id) => resolved.matches?.includes(id) === true)
            : undefined;
        return {
            ok: false,
            reason: resolved.reason === 'numeric' ? 'not-found' : resolved.reason,
            input: resolved.input,
            ...(resolved.count === undefined ? {} : { count: resolved.count }),
            ...(matches === undefined ? {} : { matches }),
        };
    };
    return {
        get capabilities() {
            return capabilities();
        },
        async sessionEvents(sessionId) {
            const hostSessionId = await sessionHost(sessionId);
            const session = hostSessionId === undefined
                ? undefined
                : liveSession(hostSessionId);
            try {
                const events = await session?.readEvents?.();
                return Array.isArray(events) ? events : [];
            }
            catch (err) {
                logger?.warn?.(`host adapter: sessionEvents(${sessionId}) 读取失败: ${errorMessage(err)}`);
                return [];
            }
        },
        async sessionHeader(sessionId) {
            const hostSessionId = await sessionHost(sessionId);
            if (hostSessionId === undefined)
                return undefined;
            try {
                return (await persistence.stat(hostSessionId))?.header;
            }
            catch {
                return undefined; // 读不到 preset 不该阻断会话打开，回落到当前 effective preset
            }
        },
        async sessionExists(sessionId) {
            const hostSessionId = await sessionHost(sessionId);
            if (hostSessionId === undefined)
                return false;
            return (await persistence.stat(hostSessionId)) !== undefined;
        },
        async sessionLog(sessionId) {
            if (typeof query.readSession !== 'function')
                return undefined;
            const hostSessionId = await sessionHost(sessionId);
            if (hostSessionId === undefined)
                return undefined;
            try {
                const snapshot = await query.readSession(hostSessionId);
                const events = snapshot?.events;
                if (!Array.isArray(events))
                    return undefined;
                return Promise.all(events.flatMap((event) => {
                    if (event === null || typeof event !== 'object')
                        return [];
                    const record = event;
                    if (typeof record.seq !== 'number' || typeof record.type !== 'string')
                        return [];
                    return [{ seq: record.seq, type: record.type, data: record.data }];
                }).map(async (event) => {
                    if (event.type !== 'assistant/message'
                        || event.data === null
                        || typeof event.data !== 'object'
                        || Array.isArray(event.data))
                        return event;
                    const prepared = await prepareEvent({
                        type: event.type,
                        data: event.data,
                    });
                    return { ...event, type: prepared.type, data: prepared.data };
                }));
            }
            catch (err) {
                logger?.warn?.(`host adapter: sessionQuery.readSession 失败: ${errorMessage(err)}`);
                return undefined;
            }
        },
        async sessionWorktree(sessionId) {
            const hostSessionId = await sessionHost(sessionId);
            return hostSessionId === undefined ? undefined : readSessionWorktree(hostSessionId);
        },
        async sessionWorktrees(ids) {
            const read = await Promise.all(ids.map(async (id) => {
                const hostSessionId = await sessionHost(id);
                return [id, hostSessionId === undefined ? undefined : await readSessionWorktree(hostSessionId)];
            }));
            const result = new Map();
            for (const [id, created] of read) {
                if (created !== undefined)
                    result.set(id, created);
            }
            return result;
        },
        async attachSessionToWorkspace(sessionId, cwd) {
            const registry = registryNow();
            try {
                const hostSessionId = await sessionHost(sessionId);
                if (hostSessionId === undefined)
                    return;
                // 归属只记账：已归属的会话不再按 cwd 重挂，否则宿主拒绝并告警
                if (registry.resolveBySession(hostSessionId) !== undefined)
                    return;
                // 不传 title：宿主按目录最后一段生成显示名（一般规律）
                const workspace = await registry.create(cwd);
                await workspace.attachSession(hostSessionId);
                logger?.debug?.(`host adapter: attached session ${hostSessionId} to workspace ${workspace.id}`);
            }
            catch (err) {
                // 仅影响侧边栏展示，绝不打断消息处理；但属异常（cwd 不匹配/目录缺失等），warn 留痕
                logger?.warn?.(`host adapter: workspace attach failed for ${sessionId}: ${errorMessage(err)}`);
            }
        },
        /** 宿主工作区快照（顺序即侧边栏顺序） */
        workspaceList,
        defaultWorkspacePath() {
            // 宿主只暴露 defaultDirectory（部署兜底 / 启动目录）：不看工作区标题，
            // 未初始化或默认项目被改名时也始终给出可用目录。
            const working = host.workingDirectory;
            if (typeof working?.defaultDirectory === 'string' && working.defaultDirectory !== '') {
                return working.defaultDirectory;
            }
            return undefined;
        },
        sessionDirectory(sessionId) {
            const session = liveSession(sessionId);
            if (session === undefined)
                return undefined;
            // workingDirectory.get(session) 覆盖运行期 cd；拿不到再退回 header.cwd
            const working = host.workingDirectory;
            if (typeof working?.get === 'function') {
                try {
                    const dir = working.get(session);
                    if (typeof dir === 'string' && dir !== '')
                        return dir;
                }
                catch {
                }
            }
            const header = session?.header;
            return typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined;
        },
        liveJobCount(sessionId) {
            const hostSessionId = sessionHostSync(sessionId);
            if (hostSessionId === undefined)
                return 0;
            const jobs = optionalService(ctx, 'jobs');
            if (jobs === undefined)
                return 0;
            try {
                return jobs.list(hostSessionId).filter((job) => job.owner === hostSessionId && (job.status === 'running' || job.status === 'stopping')).length;
            }
            catch (err) {
                logger?.debug?.(`host adapter: jobs.list 失败: ${errorMessage(err)}`);
                return 0;
            }
        },
        liveJobCounts(sessionIds) {
            const counts = new Map();
            for (const id of sessionIds)
                counts.set(id, 0);
            if (sessionIds.length === 0)
                return counts;
            const jobs = optionalService(ctx, 'jobs');
            if (jobs === undefined)
                return counts;
            try {
                const shortByHost = new Map();
                for (const id of sessionIds) {
                    const host = sessionHostSync(id);
                    if (host !== undefined)
                        shortByHost.set(host, id);
                }
                for (const job of jobs.list()) {
                    if (job.owner === undefined)
                        continue;
                    const short = shortByHost.get(job.owner);
                    if (short === undefined)
                        continue;
                    if (job.status !== 'running' && job.status !== 'stopping')
                        continue;
                    counts.set(short, (counts.get(short) ?? 0) + 1);
                }
            }
            catch (err) {
                logger?.debug?.(`host adapter: jobs.list 失败: ${errorMessage(err)}`);
            }
            return counts;
        },
        killLiveJobs(sessionId) {
            const hostSessionId = sessionHostSync(sessionId);
            if (hostSessionId === undefined)
                return 0;
            const jobs = optionalService(ctx, 'jobs');
            if (jobs === undefined)
                return 0;
            try {
                let stopped = 0;
                for (const job of jobs.list(hostSessionId)) {
                    if (job.owner !== hostSessionId)
                        continue;
                    if (job.status !== 'running' && job.status !== 'stopping')
                        continue;
                    if (jobs.kill(job.id, hostSessionId, '用户执行 /stop') === 'requested')
                        stopped += 1;
                }
                return stopped;
            }
            catch (err) {
                logger?.debug?.(`host adapter: jobs.kill 失败: ${errorMessage(err)}`);
                return 0;
            }
        },
        worktrees() {
            const raw = optionalService(ctx, 'worktrees');
            if (raw === undefined)
                return undefined;
            return {
                create: (sessionId, request, signal, onPhase) => {
                    const agent = liveAgent(sessionId);
                    if (agent === undefined)
                        return Promise.reject(new Error('session not live'));
                    return raw.create(agent, request, signal, onPhase);
                },
                restore: (sessionId, request, signal) => {
                    const agent = liveAgent(sessionId);
                    if (agent === undefined)
                        return Promise.reject(new Error('session not live'));
                    return raw.restore(agent, request, signal);
                },
            };
        },
        agentTeams() {
            const raw = optionalService(ctx, 'agentTeams');
            if (raw === undefined)
                return undefined;
            return {
                setEnabled: (sessionId, enabled, signal) => {
                    const agent = liveAgent(sessionId);
                    if (agent === undefined)
                        return Promise.reject(new Error('session not live'));
                    return raw.setEnabled(agent, enabled, signal);
                },
            };
        },
        schedule() {
            const raw = scheduleService();
            if (raw === undefined)
                return undefined;
            const warnFailure = (action, err) => {
                logger?.warn?.(`host adapter: schedule.${action} 失败: ${errorMessage(err)}`);
            };
            const action = async (name, call) => {
                try {
                    const result = await call();
                    const code = result?.code;
                    const reason = scheduleReasonFromCode(code);
                    if (reason !== undefined)
                        return { ok: false, reason };
                    if (typeof code === 'string') {
                        logger?.warn?.(`host adapter: schedule.${name} 返回未知错误码: ${code}`);
                        return { ok: false, reason: 'failed' };
                    }
                    return { ok: true };
                }
                catch (err) {
                    const reason = scheduleErrorReason(err);
                    if (reason === 'failed')
                        warnFailure(name, err);
                    return { ok: false, reason };
                }
            };
            const resolveHostId = async (shortId) => {
                let entries;
                try {
                    entries = await raw.catalog();
                }
                catch (err) {
                    const reason = scheduleErrorReason(err);
                    if (reason === 'failed')
                        warnFailure('catalog', err);
                    return { ok: false, reason };
                }
                if (!Array.isArray(entries)) {
                    logger?.warn?.('host adapter: schedule.catalog 返回无效列表');
                    return { ok: false, reason: 'failed' };
                }
                const ids = entries.flatMap((entry) => {
                    const id = typeof entry.id === 'string' ? scheduleShortId(entry.id) : undefined;
                    return id === undefined ? [] : [id];
                });
                const resolved = resolveShortId('schedule', ids, shortId);
                if (!resolved.ok) {
                    return {
                        ok: false,
                        reason: resolved.reason === 'ambiguous' || resolved.reason === 'not-found'
                            ? resolved.reason
                            : 'too-short',
                    };
                }
                const entry = entries.find((item) => typeof item.id === 'string' && scheduleShortId(item.id) === resolved.id);
                if (entry === undefined)
                    return { ok: false, reason: 'not-found' };
                return { ok: true, id: entry.id, entry };
            };
            return {
                list: async () => {
                    const entries = await raw.catalog();
                    if (!Array.isArray(entries))
                        return [];
                    return entries.flatMap((entry) => {
                        const task = scheduleTaskFrom(entry);
                        return task === undefined ? [] : [task];
                    });
                },
                find: async (rawId) => {
                    const resolved = await resolveHostId(rawId);
                    if (!resolved.ok) {
                        return {
                            ok: false,
                            reason: resolved.reason === 'failed'
                                ? 'failed'
                                : resolved.reason === 'ambiguous'
                                    ? 'ambiguous'
                                    : resolved.reason === 'too-short'
                                        ? 'too-short'
                                        : 'not-found',
                        };
                    }
                    const task = scheduleTaskFrom(resolved.entry);
                    return task === undefined ? { ok: false, reason: 'not-found' } : { ok: true, task };
                },
                setActive: async (id, active, expectedUpdatedAt) => {
                    const resolved = await resolveHostId(id);
                    if (!resolved.ok)
                        return { ok: false, reason: resolved.reason };
                    return action('edit', () => raw.edit({
                        id: resolved.id,
                        action: 'update',
                        patch: { active },
                        expectedUpdatedAt,
                    }));
                },
                run: async (id) => {
                    const resolved = await resolveHostId(id);
                    if (!resolved.ok)
                        return { ok: false, reason: resolved.reason };
                    return action('run', () => raw.run({ id: resolved.id }));
                },
                remove: async (id, expectedUpdatedAt) => {
                    const resolved = await resolveHostId(id);
                    if (!resolved.ok)
                        return { ok: false, reason: resolved.reason };
                    return action('edit', () => raw.edit({
                        id: resolved.id,
                        action: 'delete',
                        ...(expectedUpdatedAt === null ? {} : { expectedUpdatedAt }),
                    }));
                },
                clearEnded: async () => {
                    try {
                        const result = await raw.deleteInactive();
                        const deleted = result?.deleted;
                        if (typeof deleted !== 'number' || !Number.isInteger(deleted) || deleted < 0) {
                            logger?.warn?.('host adapter: schedule.deleteInactive 返回的 deleted 无效');
                            return { ok: false, reason: 'failed' };
                        }
                        return { ok: true, deleted };
                    }
                    catch (err) {
                        const reason = scheduleErrorReason(err);
                        if (reason === 'failed')
                            warnFailure('deleteInactive', err);
                        return { ok: false, reason };
                    }
                },
            };
        },
        async headOf(directory) {
            const subprocess = optionalService(ctx, 'subprocess');
            if (subprocess === undefined)
                return undefined;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), HEAD_TIMEOUT_MS);
            try {
                const git = await subprocess.resolveExecutable('git', undefined, controller.signal);
                const commit = await gitStdout(subprocess, git, directory, ['rev-parse', '--verify', 'HEAD^{commit}'], controller.signal);
                if (commit === undefined)
                    return undefined;
                const branch = await gitStdout(subprocess, git, directory, ['symbolic-ref', '-q', '--short', 'HEAD'], controller.signal);
                return { commit, ...(branch === undefined ? {} : { branch }) };
            }
            catch (err) {
                logger?.debug?.(`host adapter: headOf 失败: ${errorMessage(err)}`);
                return undefined;
            }
            finally {
                clearTimeout(timer);
            }
        },
        queueMutation() {
            // 能力探测已进入每次命令派发的热路径，服务正在挂载时也不能抛穿。
            let hasMutation = false;
            try {
                hasMutation = typeof optionalSessionController(ctx)?.updateQueue === 'function';
            }
            catch (err) {
                logger?.debug?.(`host adapter: sessionController 探测失败: ${errorMessage(err)}`);
                return undefined;
            }
            if (!hasMutation)
                return undefined;
            const mutation = {
                steer: async (sessionId, itemId) => {
                    const hostSessionId = await sessionHost(sessionId);
                    if (hostSessionId === undefined)
                        return { ok: false, reason: 'not-found' };
                    const outcome = await updateQueueAction(hostSessionId, itemId, { kind: 'steer' });
                    if (outcome.ok)
                        return { ok: true };
                    if (outcome.code === 'session/queue-item-not-found')
                        return { ok: false, reason: 'not-found' };
                    if (outcome.code === 'session/steer-unavailable')
                        return { ok: false, reason: 'steer-unavailable' };
                    if (outcome.message !== undefined) {
                        logger?.warn?.(`host adapter: sessionController.updateQueue(steer) 失败: ${outcome.message}`);
                    }
                    return {
                        ok: false,
                        reason: 'failed',
                        ...(outcome.message === undefined ? {} : { message: outcome.message }),
                    };
                },
                remove: async (sessionId, itemId) => {
                    const hostSessionId = await sessionHost(sessionId);
                    if (hostSessionId === undefined)
                        return { ok: false, reason: 'not-found' };
                    const outcome = await updateQueueAction(hostSessionId, itemId, { kind: 'remove' });
                    if (outcome.ok)
                        return { ok: true };
                    if (outcome.code === 'session/queue-item-not-found')
                        return { ok: false, reason: 'not-found' };
                    if (outcome.message !== undefined) {
                        logger?.warn?.(`host adapter: sessionController.updateQueue(remove) 失败: ${outcome.message}`);
                    }
                    return {
                        ok: false,
                        reason: 'failed',
                        ...(outcome.message === undefined ? {} : { message: outcome.message }),
                    };
                },
            };
            return mutation;
        },
        listSessions: readSessions,
        listVisibleSessions: async (currentId) => visibleSessions(await readSessions(), currentId),
        resolveSessionTarget,
        isWorkspaceTarget,
        resolveWorkspaceTarget,
        async sessionTitles(ids) {
            const titles = new Map();
            if (ids.length === 0)
                return titles;
            const shortByHost = new Map();
            for (const id of ids) {
                const host = sessionHostSync(id);
                if (host !== undefined)
                    shortByHost.set(host, id);
            }
            const hostIds = [...shortByHost.keys()];
            if (hostIds.length === 0)
                return titles;
            try {
                // 标题以权威原始日志事件为准（每会话一次完整读取），失败只影响该条，绝不影响列表本身
                const rawTitles = new Map();
                collectTitles(await query.readTitleSnapshots(hostIds), rawTitles);
                for (const [host, title] of rawTitles) {
                    const short = shortByHost.get(host);
                    if (short !== undefined)
                        titles.set(short, title);
                }
            }
            catch (err) {
                logger?.warn?.(`host adapter: 批量读取会话标题失败: ${errorMessage(err)}`);
            }
            return titles;
        },
        get hostSessionControl() {
            const controller = optionalSessionController(ctx);
            return typeof controller?.resolveAgent === 'function'
                && typeof controller.create === 'function'
                && typeof controller.cancel === 'function';
        },
        async resolveSessionAgent(sessionId) {
            const controller = optionalSessionController(ctx);
            if (typeof controller?.resolveAgent !== 'function') {
                return { ok: false, reason: 'failed', message: '宿主会话控制器不可用' };
            }
            const hostSessionId = await sessionHost(sessionId);
            if (hostSessionId === undefined)
                return { ok: false, reason: 'not-found' };
            try {
                const result = await controller.resolveAgent(hostSessionId);
                if (result !== null && typeof result === 'object' && 'agent' in result && result.agent !== undefined) {
                    registerRawAgent(result.agent);
                    return { ok: true, agent: wrapAgent(result.agent) };
                }
                const error = result !== null && typeof result === 'object' && 'error' in result ? result.error : undefined;
                const code = typeof error?.code === 'string' ? error.code : '';
                const message = typeof error?.message === 'string' ? error.message : undefined;
                if (code === 'session/not-found')
                    return { ok: false, reason: 'not-found' };
                if (code === 'session/agent-busy' || code === 'session/writer-held') {
                    return { ok: false, reason: 'locked', ...(message === undefined ? {} : { message }) };
                }
                return { ok: false, reason: 'failed', ...(message === undefined ? {} : { message }) };
            }
            catch (err) {
                return { ok: false, reason: 'failed', message: errorMessage(err) };
            }
        },
        async createHostSession(options) {
            const controller = optionalSessionController(ctx);
            if (typeof controller?.create !== 'function') {
                return { ok: false, reason: 'failed', message: '宿主会话控制器不可用' };
            }
            try {
                const hostSessionId = options.sessionId === undefined ? undefined : await sessionHost(options.sessionId);
                if (options.sessionId !== undefined && hostSessionId === undefined) {
                    return { ok: false, reason: 'failed', message: '宿主没有返回会话 id' };
                }
                const created = await controller.create({
                    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
                    ...(hostSessionId === undefined ? {} : { sessionId: hostSessionId }),
                    ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
                });
                if (typeof created?.sessionId !== 'string' || created.sessionId === '') {
                    return { ok: false, reason: 'failed', message: '宿主没有返回会话 id' };
                }
                return {
                    ok: true,
                    sessionId: registerSessionHost(created.sessionId) ?? sessionShortId(created.sessionId),
                    ...(typeof created.agentPreset === 'string' ? { agentPreset: created.agentPreset } : {}),
                };
            }
            catch (err) {
                const raw = errorMessage(err);
                const locked = /already ?owned|ownership|write handle|agent-busy|writer-held/i.test(raw)
                    || err?.code === 'session/agent-busy'
                    || err?.code === 'session/writer-held';
                return { ok: false, reason: locked ? 'locked' : 'failed', message: raw };
            }
        },
        async cancelSession(sessionId) {
            const controller = optionalSessionController(ctx);
            if (typeof controller?.cancel !== 'function')
                return { ok: false };
            const hostSessionId = await sessionHost(sessionId);
            if (hostSessionId === undefined)
                return { ok: false };
            try {
                await controller.cancel({ sessionId: hostSessionId });
                return { ok: true };
            }
            catch (err) {
                return { ok: false, message: errorMessage(err) };
            }
        },
        renameSession(sessionId, title) {
            const session = liveSession(sessionId);
            if (session === undefined)
                return { ok: false, reason: 'not-live' };
            try {
                const accepted = titleService.rename(session, title);
                const acceptedTitle = typeof accepted?.title === 'string' && accepted.title !== ''
                    ? accepted.title
                    : title;
                logger?.debug?.(`host adapter: renamed session title: ${acceptedTitle}`);
                return { ok: true, title: acceptedTitle };
            }
            catch (err) {
                return renameFailure(err);
            }
        },
        async archiveSession(sessionId) {
            const registry = registryNow();
            try {
                const hostSessionId = await sessionHost(sessionId);
                if (hostSessionId === undefined)
                    return { ok: false, reason: 'not-found' };
                // stopActivity：宿主先让 providers 停掉该会话的工作再写归档集，避免
                // 活跃会话被 session-active 拒绝；进程内的 agent 由 manager 先释放
                await registry.archiveSession(hostSessionId, { stopActivity: true });
                logger?.debug?.(`host adapter: archived session ${hostSessionId}`);
                return { ok: true };
            }
            catch (err) {
                return archiveFailure(err);
            }
        },
        async unarchiveSession(sessionId) {
            const registry = registryNow();
            try {
                const hostSessionId = await sessionHost(sessionId);
                if (hostSessionId === undefined)
                    return { ok: false, reason: 'not-found' };
                await registry.unarchiveSession(hostSessionId);
                logger?.debug?.(`host adapter: unarchived session ${hostSessionId}`);
                return { ok: true };
            }
            catch (err) {
                return archiveFailure(err);
            }
        },
        archivedSessionIds() {
            return new Set([...(registryNow().archivedSessionIds ?? [])].map((id) => registerSessionHost(id) ?? id));
        },
        pinnedSessionIds() {
            return new Set([...(registryNow().pinnedSessionIds ?? [])].map((id) => registerSessionHost(id) ?? id));
        },
        workspaceRegistry: () => wrappedWorkspaceRegistry(),
        onAgentDisposed(handler) {
            ctx.on('agent/disposed', (payload) => {
                const id = payload?.agent?.id;
                if (typeof id === 'string' && id !== '')
                    handler(registerSessionHost(id) ?? id);
            }, { global: true });
        },
        onSessionArchived(handler) {
            ctx.on('workspace/session-archived', (payload) => {
                const id = payload?.sessionId;
                if (typeof id === 'string' && id !== '')
                    handler(registerSessionHost(id) ?? id);
            }, { global: true });
        },
        onSessionEvent(handler) {
            ctx.on('session/event', (session, event) => {
                const id = session?.header?.id;
                if (typeof id !== 'string' || id === '')
                    return;
                const shortId = registerSessionHost(id) ?? id;
                registerSessionHost(session.header?.parentSession);
                void prepareEvent(event).then((prepared) => {
                    handler(shortId, prepared);
                }, (err) => {
                    logger?.warn?.(`host adapter: 会话事件准备失败 sessionId=${id} type=${event?.type}: ${errorMessage(err)}`);
                });
            }, { global: true });
        },
        onRequests(handlers) {
            const eventTarget = ctx;
            // 两个瀑布事件都按 agent 作用域派发：根作用域监听器必须带 global，
            // prepend 让 QQ 先于 Web 端 answerer 取得请求。
            eventTarget.on('user-questions/request', (req, next) => {
                const nextFn = next;
                return handlers.question(shortRequest(normalizeQuestionRequest(req)), () => nextFn());
            }, { global: true, prepend: true });
            eventTarget.on('approval/request', (req, next) => {
                const nextFn = next;
                return normalizeApprovalRequest(req).then(request => handlers.approval(shortRequest(request), () => nextFn()));
            }, { global: true, prepend: true });
        },
        presentToolResult(sessionId, name, rawArgs, data) {
            const registry = optionalService(ctx, 'tools');
            if (registry === undefined)
                return undefined;
            const agent = liveAgent(sessionId);
            if (agent === undefined)
                return undefined;
            try {
                const tool = registry.get(name, agent);
                if (tool?.presentResult === undefined)
                    return undefined;
                const payload = data;
                const block = payload?.message?.content?.[0];
                if (block?.type !== 'tool-result')
                    return undefined;
                const content = block?.content ?? [];
                return tool.presentResult(JSON.parse(rawArgs), {
                    content,
                    isError: block?.isError === true,
                    ...(payload.meta !== undefined ? { meta: payload.meta } : {}),
                });
            }
            catch {
                return undefined;
            }
        },
        createUserMessage(text) {
            return createUserMessage({
                content: [{ type: 'text', text }],
                source: { kind: 'user' },
            });
        },
        // 软依赖一律现读：组合包注册服务与插件 apply 并发，构造期取值会把「此刻没有」固化成「永远没有」
        agentPresets: () => optionalService(ctx, 'agentPresets'),
        sessionReferences() {
            if (sessionReferenceResolverOf(ctx) === undefined)
                return undefined;
            return {
                async resolve(sessionId, text) {
                    const resolver = sessionReferenceResolverOf(ctx);
                    if (resolver === undefined)
                        return text;
                    const wanted = new Set(extractShortIdReferences('session', text));
                    if (wanted.size === 0)
                        return text;
                    const agent = liveAgent(sessionId);
                    if (agent === undefined)
                        return text;
                    try {
                        const candidates = await resolver.remoteExportCandidates(agent, '', new AbortController().signal);
                        const mentions = new Map();
                        for (const candidate of candidates ?? []) {
                            if (typeof candidate.mention !== 'string' || candidate.mention === '')
                                continue;
                            const id = registerSessionHost(candidate.sessionId) ?? candidate.sessionId;
                            if (wanted.has(id))
                                mentions.set(id, candidate.mention);
                        }
                        return replaceShortIdReferences('session', text, (id) => mentions.get(id));
                    }
                    catch (err) {
                        logger?.warn?.(`host adapter: 会话引用翻译失败: ${errorMessage(err)}`);
                        return text;
                    }
                },
            };
        },
        settings() {
            const service = optionalService(ctx, 'settings');
            if (service === undefined)
                throw new Error('settings service unavailable');
            return service;
        },
        permissionPresets() {
            const raw = optionalService(ctx, 'permissionPresets');
            if (raw === undefined)
                throw new Error('permissionPresets service unavailable');
            const sessionOf = (sessionId) => {
                const session = liveSession(sessionId);
                if (session === undefined)
                    throw new Error('session not live');
                return session;
            };
            return {
                get names() { return raw.names; },
                get defaultPreset() { return raw.defaultPreset; },
                current: (sessionId) => raw.current(sessionOf(sessionId)),
                set: (sessionId, name) => raw.set(sessionOf(sessionId), name),
                ...(raw.optionOf === undefined ? {} : { optionOf: (name) => raw.optionOf(name) }),
                ...(raw.catalog === undefined ? {} : { catalog: () => raw.catalog() }),
            };
        },
        commands() {
            const raw = optionalService(ctx, 'commands');
            if (raw === undefined)
                throw new Error('commands service unavailable');
            return {
                find: (sessionId, name) => {
                    const agent = liveAgent(sessionId);
                    return agent === undefined ? undefined : raw.find(agent, name);
                },
                execute: (sessionId, line, attachments, signal) => {
                    const agent = liveAgent(sessionId);
                    return agent === undefined
                        ? Promise.resolve(undefined)
                        : raw.execute(agent, line, attachments, signal);
                },
            };
        },
        sessionProjections() {
            const raw = optionalService(ctx, 'sessionProjections');
            if (raw === undefined)
                throw new Error('sessionProjections service unavailable');
            return {
                projection: (sessionId, key) => {
                    const session = liveSession(sessionId);
                    if (session === undefined)
                        return undefined;
                    const snapshot = raw.getProjections(session, [key]);
                    if (snapshot.meta?.[key]?.error === true)
                        return undefined;
                    const value = snapshot.values?.[key];
                    if (value === undefined)
                        return undefined;
                    if (key === 'worktree')
                        return Array.isArray(value) ? { created: value } : undefined;
                    if (key === 'modelSelection')
                        return modelSelectionState(value);
                    return value;
                },
            };
        },
        mintSessionId() {
            const hostId = `session-${randomUUID()}`;
            registerSessionHost(hostId);
            return sessionShortId(hostId);
        },
        agents() {
            return wrappedAgents();
        },
        ...createHostModelPort(ctx, logger),
    };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function sameSelection(left, right) {
    return left.provider === right.provider
        && left.model === right.model
        && left.reasoningEffort === right.reasoningEffort;
}
/** 宿主只发布下一次选择；还原 QQ 对尚未被请求消费的待定选择与最近选择的区分。 */
function modelSelectionState(value) {
    if (!isRecord(value))
        return undefined;
    const lastUsed = isRecord(value.lastUsed) ? value.lastUsed : null;
    const next = isRecord(value.next) ? value.next : null;
    return {
        lastUsed,
        pending: next !== null && (lastUsed === null || !sameSelection(lastUsed, next)) ? next : null,
    };
}
/**
 * 把标题服务抛出的错误归一成改名结果。
 * 按类名而非 instanceof 判定：宿主可能装了同一个包的另一个副本。
 * 会话已关闭时宿主报错文本不统一，按关键字识别成 `not-live`。
 */
function renameFailure(err) {
    const name = err instanceof Error ? err.name : '';
    const message = errorMessage(err);
    if (name === 'SessionTitleInvalidError')
        return { ok: false, reason: 'invalid', message };
    if (/not\s+(?:live|active|open)|disposed|closed/i.test(message)) {
        return { ok: false, reason: 'not-live', message };
    }
    return { ok: false, reason: 'failed', message };
}
/**
 * 把 registry 抛出的错误归一成归档结果；`name` 判定同 renameFailure，
 * `message` 只带宿主原文，失败文案由功能层拼。
 */
function archiveFailure(err) {
    const message = errorMessage(err);
    const name = err instanceof Error ? err.name : '';
    if (name === 'WorkspaceUnknownSessionError') {
        return { ok: false, reason: 'not-found' };
    }
    if (name === 'WorkspaceActiveSessionError') {
        return { ok: false, reason: 'busy' };
    }
    return { ok: false, reason: 'failed', message };
}
//# sourceMappingURL=adapter.js.map