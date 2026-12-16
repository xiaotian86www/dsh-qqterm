import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { basename } from 'node:path';
import { optionalService, errorMessage, shortSessionId } from "../features/shared/utils.js";
import { applySessionMentions, collectSessionRefIds } from "../features/shared/session-reference.js";
const APPROVAL_COMMAND_CLIP = 500;
/** 从会话日志按 callId 找回被 gate 的命令；没有 live session 时只是拿不到命令原文 */
function approvalCommandOf(req) {
    if (typeof req.callId !== 'string')
        return undefined;
    const events = req.agent?.session?.snapshotEvents?.();
    if (!Array.isArray(events))
        return undefined;
    for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i];
        if (!event || event.type !== 'tool/call')
            continue;
        const data = event.data;
        if (String(data?.callId) !== req.callId)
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
            // 非 JSON，回退到原始字符串
        }
        return raw.length <= APPROVAL_COMMAND_CLIP ? raw : `${raw.slice(0, APPROVAL_COMMAND_CLIP)}…`;
    }
    return undefined;
}
/** 现读跨会话引用服务；服务在但形状不对按缺失处理 */
function sessionReferenceResolverOf(ctx) {
    const resolver = optionalService(ctx, 'sessionReferenceResolver');
    return resolver !== undefined && typeof resolver.remoteExportCandidates === 'function'
        ? resolver
        : undefined;
}
/** 候选表按这次要引用的 id 收窄；短 id 与完整 id 都进表 */
function mentionMapFor(candidates, refIds) {
    const wanted = new Set(refIds);
    const map = new Map();
    for (const candidate of candidates) {
        if (typeof candidate.mention !== 'string' || candidate.mention === '')
            continue;
        const short = shortSessionId(candidate.sessionId);
        if (!wanted.has(candidate.sessionId) && !wanted.has(short))
            continue;
        map.set(candidate.sessionId, candidate.mention);
        map.set(short, candidate.mention);
    }
    return map;
}
const HEAD_TIMEOUT_MS = 5_000;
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
const DEFAULT_WORKSPACE_TITLE = 'default-workspace';
function hostSessionFrom(record) {
    const raw = record;
    const header = raw?.header;
    if (!header || typeof header !== 'object')
        return undefined;
    const id = header['id'];
    if (typeof id !== 'string' || id === '')
        return undefined;
    return {
        id,
        createdAt: typeof header['createdAt'] === 'number' ? header['createdAt'] : 0,
        updatedAt: typeof header['createdAt'] === 'number' ? header['createdAt'] : 0,
        isSeeded: header['isSeeded'] === true,
        live: raw?.live === true,
        blank: false,
        ...(typeof header['cwd'] === 'string' ? { cwd: header['cwd'] } : {}),
        ...(typeof header['parentSession'] === 'string' ? { parentSession: header['parentSession'] } : {}),
        ...(header['origin'] === 'subagent' ? { origin: 'subagent' } : {}),
    };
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
async function sessionListMeta(controller, logger) {
    const recency = new Map();
    const blank = new Set();
    if (typeof controller?.list !== 'function')
        return { recency, blank };
    try {
        const result = await controller.list({});
        for (const item of result?.items ?? []) {
            const raw = item;
            if (raw === null || typeof raw.sessionId !== 'string')
                continue;
            if (typeof raw.updatedAt === 'number')
                recency.set(raw.sessionId, raw.updatedAt);
            if (raw.blank === true)
                blank.add(raw.sessionId);
        }
    }
    catch (err) {
        logger?.warn?.(`host adapter: sessionController.list 失败，活跃时间回退成创建时间: ${errorMessage(err)}`);
    }
    return { recency, blank };
}
function optionalSessionController(ctx) {
    return optionalService(ctx, 'sessionController');
}
function optionalWorkspaceRegistry(ctx) {
    return optionalService(ctx, 'workspaceRegistry');
}
/** 把宿主 inbox 的未知形状规整成 {nextTurn,nextStep} 的 id 列表 */
function normalizeInbox(raw) {
    let source = raw;
    if (typeof source === 'function') {
        try {
            source = source();
        }
        catch {
            source = undefined;
        }
    }
    const item = (value) => {
        if (!Array.isArray(value))
            return [];
        return value.flatMap((entry) => {
            if (typeof entry === 'string' && entry !== '')
                return [{ id: entry }];
            const id = entry !== null && typeof entry === 'object' ? entry.id : undefined;
            return typeof id === 'string' && id !== '' ? [{ id }] : [];
        });
    };
    const object = source;
    return {
        nextTurn: item(object?.nextTurn),
        nextStep: item(object?.nextStep),
    };
}
const AGENT_PRESET_SETTINGS_NS = 'agent-preset-registry';
const PERMISSION_SETTINGS_NS = 'permission';
export function createHostAdapter(ctx, logger) {
    const host = ctx;
    const persistence = host.sessionPersistence;
    const query = host.sessionQuery;
    const titleService = host.sessionTitle;
    const registryNow = () => optionalWorkspaceRegistry(ctx);
    const rawAgents = () => {
        try {
            return optionalService(ctx, 'agents');
        }
        catch {
            return undefined;
        }
    };
    const liveAgent = (sessionId) => {
        try {
            const agent = rawAgents()?.get(sessionId);
            return agent !== undefined && agent !== null && typeof agent === 'object' ? agent : undefined;
        }
        catch {
            return undefined;
        }
    };
    const liveSession = (sessionId) => liveAgent(sessionId)?.session;
    const agentOf = (token) => (token !== null && typeof token === 'object' ? token : undefined);
    const makeUserMessage = (text) => createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
    });
    const wrapHandle = (raw) => {
        const agent = raw?.agent ?? raw;
        return {
            token: agent,
            dispose: async () => {
                if (typeof raw?.dispose === 'function')
                    await raw.dispose();
            },
        };
    };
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
        if (registry === undefined)
            return [];
        try {
            return registry.list().flatMap((workspace) => {
                if (typeof workspace?.path !== 'string' || typeof workspace.id !== 'string')
                    return [];
                const sessionIds = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [];
                const title = typeof workspace.title === 'string' && workspace.title !== ''
                    ? workspace.title
                    : basename(workspace.path);
                return [{ id: workspace.id, title, path: workspace.path, sessionIds: [...sessionIds] }];
            });
        }
        catch (err) {
            logger?.warn?.(`host adapter: workspaceRegistry.list 失败: ${errorMessage(err)}`);
            return [];
        }
    };
    let questionHandler;
    let approvalHandler;
    const eventCtx = ctx;
    let questionSubscribed = false;
    let approvalSubscribed = false;
    const subscribeQuestion = () => {
        if (questionSubscribed || typeof eventCtx.on !== 'function')
            return;
        questionSubscribed = true;
        eventCtx.on('user-questions/request', (raw, next) => {
            const request = raw;
            const sessionId = request?.agent?.id;
            const nextFn = next;
            if (questionHandler === undefined || typeof sessionId !== 'string' || sessionId === '')
                return nextFn();
            const result = questionHandler({
                sessionId,
                questions: (Array.isArray(request.questions) ? request.questions : []),
                ...(request.signal === undefined ? {} : { signal: request.signal }),
                next: next,
            });
            return result === undefined ? nextFn() : result;
        }, { global: true, prepend: true });
    };
    const subscribeApproval = () => {
        if (approvalSubscribed || typeof eventCtx.on !== 'function')
            return;
        approvalSubscribed = true;
        eventCtx.on('approval/request', (raw, next) => {
            const request = raw;
            const sessionId = request?.agent?.id;
            const nextFn = next;
            if (approvalHandler === undefined || typeof sessionId !== 'string' || sessionId === '')
                return nextFn();
            const command = approvalCommandOf(request);
            const result = approvalHandler({
                sessionId,
                toolName: typeof request.toolName === 'string' ? request.toolName : '',
                ...(typeof request.callId === 'string' ? { callId: request.callId } : {}),
                ...(command === undefined ? {} : { command }),
                ...(typeof request.reason === 'string' ? { reason: request.reason } : {}),
                ...(request.signal === undefined ? {} : { signal: request.signal }),
                next: next,
            });
            return result === undefined ? nextFn() : result;
        }, { global: true, prepend: true });
    };
    const settingsUpdate = async (ns, patch) => {
        const service = optionalService(ctx, 'settings');
        if (service === undefined)
            throw new Error('settings 服务不可用');
        await service.update(ns, patch);
    };
    const permissionRaw = () => {
        const raw = optionalService(ctx, 'permissionPresets');
        if (raw === undefined)
            throw new Error('permissionPresets 服务不可用');
        return raw;
    };
    const sessionOf = (sessionId) => {
        const session = liveSession(sessionId);
        if (session === undefined)
            throw new Error('会话不在线');
        return session;
    };
    return {
        // ── AgentPort ──
        liveToken(sessionId) {
            const agent = liveAgent(sessionId);
            return agent === undefined ? undefined : agent;
        },
        status(token) {
            const agent = agentOf(token);
            if (agent === undefined)
                return undefined;
            const value = agent.status;
            if (value === 'running')
                return 'running';
            if (value === 'stopped' || value === 'disposed' || value === 'failed')
                return 'stopped';
            return 'idle';
        },
        cancel(token, cause) {
            const agent = agentOf(token);
            if (agent === undefined)
                return;
            agent.cancel?.(cause);
        },
        steer(token, text) {
            const agent = agentOf(token);
            if (agent === undefined)
                throw new Error('会话不在线');
            const message = makeUserMessage(text);
            if (typeof agent.steer !== 'function')
                throw new Error('宿主 agent 不支持插话');
            agent.steer(message);
            return message.id;
        },
        followup(token, text) {
            const agent = agentOf(token);
            if (agent === undefined)
                throw new Error('会话不在线');
            const message = makeUserMessage(text);
            if (typeof agent.followup !== 'function')
                throw new Error('宿主 agent 不支持 followup');
            agent.followup(message);
            return message.id;
        },
        selectModel(token, selection) {
            const agent = agentOf(token);
            if (agent === undefined || typeof agent.model?.select !== 'function')
                throw new Error('会话不在线');
            agent.model.select(selection);
        },
        requestHeader(token) {
            const agent = agentOf(token);
            try {
                const header = agent?.session?.requestHeader?.();
                return header;
            }
            catch {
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
            ctx.on('agent/disposed', (payload) => {
                const agent = payload?.agent;
                if (agent === null || typeof agent !== 'object')
                    return;
                const id = agent.id;
                if (typeof id !== 'string' || id === '')
                    return;
                const event = { sessionId: id, token: agent };
                handler(event);
            }, { global: true });
        },
        async create(options) {
            const registry = rawAgents();
            if (registry === undefined)
                throw new Error('agents 服务不可用');
            return wrapHandle(await registry.create(options));
        },
        async resume(options) {
            const registry = rawAgents();
            if (registry === undefined)
                throw new Error('agents 服务不可用');
            return wrapHandle(await registry.resume(options));
        },
        // ── HostPort: 会话事件与问答题 ──
        sessionEvents(sessionId) {
            const session = liveSession(sessionId);
            return session?.snapshotEvents?.() ?? [];
        },
        async sessionLog(sessionId) {
            if (typeof query.readSession !== 'function')
                return undefined;
            try {
                const snapshot = await query.readSession(sessionId);
                const events = snapshot?.events;
                if (!Array.isArray(events))
                    return undefined;
                return events.flatMap((event) => {
                    if (event === null || typeof event !== 'object')
                        return [];
                    const record = event;
                    if (typeof record.seq !== 'number' || typeof record.type !== 'string')
                        return [];
                    return [{
                            seq: record.seq,
                            type: record.type,
                            ...(typeof record.time === 'number' ? { time: record.time } : {}),
                            ...(record.data !== undefined ? { data: record.data } : {}),
                            ...(record.message !== undefined ? { message: record.message } : {}),
                        }];
                });
            }
            catch (err) {
                logger?.warn?.(`host adapter: sessionQuery.readSession 失败: ${errorMessage(err)}`);
                return undefined;
            }
        },
        async pendingQuestions(sessionId) {
            const projections = optionalService(ctx, 'sessionProjections');
            if (projections === undefined || typeof query.inspectSession !== 'function')
                return undefined;
            try {
                return await query.inspectSession(sessionId, (session) => {
                    const snapshot = projections.snapshot(session, ['userQuestions']);
                    const view = snapshot?.values?.userQuestions;
                    if (!Array.isArray(view?.active))
                        return [];
                    const waiting = [];
                    for (const item of view.active) {
                        if (item === null || typeof item !== 'object')
                            continue;
                        const entry = item;
                        if (typeof entry.callId !== 'string' || !Array.isArray(entry.questions))
                            continue;
                        waiting.push({ callId: entry.callId, questions: entry.questions });
                    }
                    return waiting;
                });
            }
            catch (err) {
                logger?.warn?.(`host adapter: sessionProjections.snapshot 失败: ${errorMessage(err)}`);
                return undefined;
            }
        },
        async sessionHeader(sessionId) {
            try {
                return (await persistence.stat(sessionId))?.header;
            }
            catch {
                return undefined;
            }
        },
        async sessionExists(sessionId) {
            return (await persistence.stat(sessionId)) !== undefined;
        },
        async attachSessionToWorkspace(sessionId, cwd) {
            const registry = registryNow();
            if (registry === undefined)
                return;
            try {
                const workspace = await registry.create(cwd);
                await workspace.attachSession(sessionId);
                logger?.debug?.(`host adapter: attached session ${sessionId} to workspace ${typeof workspace.path === 'string' ? workspace.path : cwd}`);
            }
            catch (err) {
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
                    .filter((info) => info !== undefined)
                    .map((info) => {
                    const updatedAt = meta.recency.get(info.id);
                    return {
                        ...info,
                        ...(meta.blank.has(info.id) ? { blank: true } : {}),
                        ...(updatedAt === undefined ? {} : { updatedAt }),
                    };
                });
            }
            catch (err) {
                logger?.warn?.(`host adapter: sessionQuery.listSessions 失败: ${errorMessage(err)}`);
                return [];
            }
        },
        async sessionTitles(ids) {
            const titles = new Map();
            if (ids.length === 0)
                return titles;
            try {
                collectTitles(await query.readTitleSnapshots(ids), titles);
            }
            catch (err) {
                logger?.warn?.(`host adapter: 批量读取会话标题失败: ${errorMessage(err)}`);
            }
            return titles;
        },
        async sessionWorktree(sessionId) {
            const projections = optionalService(ctx, 'sessionProjections');
            if (projections === undefined || typeof query.inspectSession !== 'function')
                return undefined;
            try {
                return await query.inspectSession(sessionId, (session) => {
                    const snapshot = projections.snapshot(session, ['worktree']);
                    const created = snapshot?.values?.worktree?.created;
                    return Array.isArray(created) && created.length > 0;
                });
            }
            catch (err) {
                logger?.warn?.(`host adapter: sessionProjections.worktree 失败: ${errorMessage(err)}`);
                return undefined;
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
            if (registry === undefined)
                return workspaceUnavailable('archive');
            try {
                await registry.archiveSession(sessionId, { stopActivity: true });
                logger?.debug?.(`host adapter: archived session ${sessionId}`);
                return { ok: true };
            }
            catch (err) {
                return archiveFailure(err, 'archive', sessionId);
            }
        },
        async unarchiveSession(sessionId) {
            const registry = registryNow();
            if (registry === undefined)
                return workspaceUnavailable('unarchive');
            try {
                await registry.unarchiveSession(sessionId);
                logger?.debug?.(`host adapter: unarchived session ${sessionId}`);
                return { ok: true };
            }
            catch (err) {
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
            if (auto)
                return auto.path;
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
            const working = host.workingDirectory;
            if (typeof working?.get === 'function') {
                try {
                    const dir = working.get(session);
                    if (typeof dir === 'string' && dir !== '')
                        return dir;
                }
                catch {
                    // 服务形态差异 → 走 header
                }
            }
            const header = session?.header;
            return typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined;
        },
        liveJobCount(sessionId) {
            const jobs = optionalService(ctx, 'jobs');
            if (jobs === undefined)
                return 0;
            try {
                return jobs.list(sessionId).filter((job) => job.owner === sessionId && (job.status === 'running' || job.status === 'stopping')).length;
            }
            catch (err) {
                logger?.debug?.(`host adapter: jobs.list 失败: ${errorMessage(err)}`);
                return 0;
            }
        },
        killLiveJobs(sessionId) {
            const jobs = optionalService(ctx, 'jobs');
            if (jobs === undefined)
                return 0;
            try {
                let stopped = 0;
                for (const job of jobs.list(sessionId)) {
                    if (job.owner !== sessionId)
                        continue;
                    if (job.status !== 'running' && job.status !== 'stopping')
                        continue;
                    if (jobs.kill(job.id, sessionId, '用户执行 /stop') === 'requested')
                        stopped += 1;
                }
                return stopped;
            }
            catch (err) {
                logger?.debug?.(`host adapter: jobs.kill 失败: ${errorMessage(err)}`);
                return 0;
            }
        },
        worktreesAvailable() {
            try {
                return optionalService(ctx, 'worktrees') !== undefined;
            }
            catch {
                return false;
            }
        },
        teamsAvailable() {
            try {
                return optionalService(ctx, 'agentTeams') !== undefined;
            }
            catch {
                return false;
            }
        },
        onSessionArchived(handler) {
            ctx.on('workspace/session-archived', (payload) => {
                const id = payload?.sessionId;
                if (typeof id === 'string' && id !== '')
                    handler(id);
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
            ctx.on('session/event', (session, event) => {
                const id = session?.header?.id;
                if (typeof id === 'string' && id !== '')
                    handler(id, event);
            }, { global: true });
        },
        // ── HostPort: 预设 / 权限 / 模型 / 工作区 / 任务 ──
        defaultAgentPresetId() {
            const raw = optionalService(ctx, 'agentPresets');
            if (raw === undefined)
                return undefined;
            return typeof raw.defaultId === 'string' ? raw.defaultId : undefined;
        },
        async listAgentPresets() {
            const raw = optionalService(ctx, 'agentPresets');
            if (raw === undefined || typeof raw.list !== 'function')
                return [];
            return raw.list();
        },
        async resolveAgentPreset(id) {
            const raw = optionalService(ctx, 'agentPresets');
            if (raw === undefined || typeof raw.resolve !== 'function')
                throw new Error('agentPresets 服务不可用');
            return raw.resolve(id);
        },
        async mountAgentPreset(agentCtx, id) {
            const raw = optionalService(ctx, 'agentPresets');
            if (raw === undefined || typeof raw.mount !== 'function')
                throw new Error('agentPresets 服务不可用');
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
                if (detail === undefined)
                    return { value: name };
                return {
                    ...(typeof detail.value === 'string' && detail.value !== '' ? { value: detail.value } : { value: name }),
                    ...(typeof detail.name === 'string' ? { name: detail.name } : {}),
                    ...(typeof detail.description === 'string' ? { description: detail.description } : {}),
                };
            });
            const rows = baseRows.map((row) => {
                if (typeof row.value !== 'string' || row.value === '' || row.name !== undefined || typeof raw.optionOf !== 'function')
                    return row;
                const detail = raw.optionOf(row.value);
                if (detail === undefined)
                    return row;
                return {
                    ...row,
                    ...(typeof detail.name === 'string' ? { name: detail.name } : {}),
                    ...(row.description === undefined && typeof detail.description === 'string' ? { description: detail.description } : {}),
                };
            });
            const defaultValues = new Set(catalog?.defaultOptions?.flatMap((row) => (typeof row.value === 'string' && row.value !== '' ? [row.value] : []))
                ?? (raw.names ?? []).filter((name) => name !== 'auto'));
            const list = [];
            for (const row of rows) {
                if (typeof row.value !== 'string' || row.value === '')
                    continue;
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
            if (typeof preset !== 'string' || preset === '')
                throw new Error('permissionPresets 默认预设不可用');
            return preset;
        },
        async saveDefaultPermissionPreset(preset) {
            await settingsUpdate(PERMISSION_SETTINGS_NS, { defaultPreset: preset });
        },
        sessionPermissionPreset(sessionId) {
            const raw = permissionRaw();
            if (typeof raw.current !== 'function')
                throw new Error('permissionPresets 服务不可用');
            return raw.current(sessionOf(sessionId));
        },
        setSessionPermissionPreset(sessionId, preset) {
            const raw = permissionRaw();
            if (typeof raw.set !== 'function')
                throw new Error('permissionPresets 服务不可用');
            raw.set(sessionOf(sessionId), preset);
        },
        async setSessionTeamEnabled(sessionId, enabled) {
            const raw = optionalService(ctx, 'agentTeams');
            if (raw === undefined)
                throw new Error('agentTeams 服务不可用');
            const agent = liveAgent(sessionId);
            if (agent === undefined)
                throw new Error('会话不在线');
            await raw.setEnabled(agent, enabled);
        },
        sessionTeamEnabled(sessionId) {
            const raw = optionalService(ctx, 'sessionProjections');
            const session = raw === undefined ? undefined : liveSession(sessionId);
            if (raw === undefined || session === undefined)
                return undefined;
            try {
                const state = raw.stateOf(session, 'agentTeam');
                if (state === undefined)
                    return undefined;
                return state.enabled === true;
            }
            catch {
                return undefined;
            }
        },
        modelSelectionState(sessionId) {
            const raw = optionalService(ctx, 'sessionProjections');
            const session = raw === undefined ? undefined : liveSession(sessionId);
            if (raw === undefined || session === undefined)
                return undefined;
            try {
                return raw.stateOf(session, 'modelSelection');
            }
            catch {
                return undefined;
            }
        },
        worktreeCreations(sessionId) {
            const raw = optionalService(ctx, 'sessionProjections');
            const session = raw === undefined ? undefined : liveSession(sessionId);
            if (raw === undefined || session === undefined)
                return [];
            try {
                const state = raw.stateOf(session, 'worktree');
                return Array.isArray(state?.created) ? state.created : [];
            }
            catch {
                return [];
            }
        },
        defaultModelSelection() {
            const raw = optionalService(ctx, 'agentDefaultModel');
            if (raw === undefined)
                throw new Error('agentDefaultModel 服务不可用');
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
            const raw = optionalService(ctx, 'agentDefaultModel');
            if (raw === undefined)
                throw new Error('agentDefaultModel 服务不可用');
            await raw.saveSelection(selection);
        },
        listModelProviders() {
            const raw = optionalService(ctx, 'llm');
            if (raw === undefined)
                throw new Error('llm 服务不可用');
            return raw.listProviders().flatMap((provider) => (typeof provider?.id === 'string' && provider.id !== ''
                ? [{
                        id: provider.id,
                        ...(typeof provider.name === 'string' ? { name: provider.name } : {}),
                    }]
                : []));
        },
        async listProviderModels(providerId) {
            const raw = optionalService(ctx, 'llm');
            if (raw === undefined)
                throw new Error('llm 服务不可用');
            return (await raw.listModels(providerId)).flatMap((model) => (typeof model?.id === 'string' && model.id !== ''
                ? [{
                        id: model.id,
                        ...(typeof model.name === 'string' ? { name: model.name } : {}),
                    }]
                : []));
        },
        async modelReasoning(providerId, model) {
            const raw = optionalService(ctx, 'llm');
            if (raw === undefined || typeof raw.resolveModelInfo !== 'function')
                return undefined;
            const info = await raw.resolveModelInfo(providerId, model);
            const reasoning = info?.reasoning;
            if (reasoning === undefined)
                return undefined;
            const efforts = Array.isArray(reasoning.efforts)
                ? reasoning.efforts.flatMap((entry) => (entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && entry.id !== ''
                    ? [{
                            id: entry.id,
                            ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
                            ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
                        }]
                    : []))
                : undefined;
            return {
                ...(efforts === undefined ? {} : { efforts }),
                ...(typeof reasoning.defaultEffort === 'string' ? { defaultEffort: reasoning.defaultEffort } : {}),
            };
        },
        async translateSessionReferences(sessionId, text) {
            const refIds = collectSessionRefIds(text);
            if (refIds.length === 0)
                return text;
            const resolver = sessionReferenceResolverOf(ctx);
            if (resolver === undefined)
                return text;
            const agent = liveAgent(sessionId);
            if (agent === undefined)
                return text;
            try {
                const candidates = await resolver.remoteExportCandidates(agent, '', new AbortController().signal);
                return applySessionMentions(text, mentionMapFor(candidates ?? [], refIds));
            }
            catch (err) {
                logger?.warn?.(`host adapter: 会话引用翻译失败: ${errorMessage(err)}`);
                return text;
            }
        },
        sessionReferencesAvailable() {
            return sessionReferenceResolverOf(ctx) !== undefined;
        },
        busySubmitMode() {
            try {
                const service = optionalService(ctx, 'settings');
                const entries = service?.describe?.() ?? [];
                for (const raw of entries) {
                    const entry = raw;
                    if (entry.ns !== 'ui-conversation')
                        continue;
                    const value = entry.value;
                    return value?.busyEnter === 'steer' ? 'steer' : 'queue';
                }
                return 'queue';
            }
            catch (err) {
                logger?.debug?.(`host adapter: busyEnter 读取失败: ${errorMessage(err)}`);
                return 'queue';
            }
        },
        queueMutationAvailable() {
            try {
                return typeof optionalSessionController(ctx)?.updateQueue === 'function';
            }
            catch (err) {
                logger?.debug?.(`host adapter: sessionController 探测失败: ${errorMessage(err)}`);
                return false;
            }
        },
        async steerQueuedPrompt(sessionId, itemId) {
            const outcome = await updateQueueAction(sessionId, itemId, { kind: 'steer' });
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
        async removeQueuedPrompt(sessionId, itemId) {
            const outcome = await updateQueueAction(sessionId, itemId, { kind: 'remove' });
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
        async createWorktree(sessionId, request, signal, onPhase) {
            const raw = optionalService(ctx, 'worktrees');
            if (raw === undefined)
                throw new Error('worktrees 服务不可用');
            const agent = liveAgent(sessionId);
            if (agent === undefined)
                throw new Error('会话不在线');
            return raw.create(agent, request, signal, onPhase);
        },
        async restoreWorktree(sessionId, request, signal) {
            const raw = optionalService(ctx, 'worktrees');
            if (raw === undefined)
                throw new Error('worktrees 服务不可用');
            const agent = liveAgent(sessionId);
            if (agent === undefined)
                throw new Error('会话不在线');
            return raw.restore(agent, request, signal);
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
        hasHostCommand(sessionId, name) {
            const raw = optionalService(ctx, 'commands');
            const agent = liveAgent(sessionId);
            if (raw === undefined || agent === undefined)
                return false;
            try {
                return raw.find(agent, name) !== undefined;
            }
            catch {
                return false;
            }
        },
        async executeHostCommand(sessionId, line, attachments, signal) {
            const raw = optionalService(ctx, 'commands');
            const agent = liveAgent(sessionId);
            if (raw === undefined || agent === undefined)
                return undefined;
            const executed = await raw.execute(agent, line, attachments, signal);
            return executed;
        },
    };
}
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
function workspaceUnavailable(verb) {
    const action = verb === 'archive' ? '归档' : '取消归档';
    return { ok: false, reason: 'unavailable', message: `当前部署不支持${action}` };
}
function archiveFailure(err, verb, sessionId) {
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
//# sourceMappingURL=adapter.js.map