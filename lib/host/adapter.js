import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { basename } from 'node:path';
import { createEventImagePreparer } from "./image-source.js";
import { optionalService } from "./optional-service.js";
import { errorMessage } from "../errors.js";
import { shortSessionId } from "../features/session/session-id.js";
import { applySessionMentions, collectSessionRefIds } from "../features/session/session-reference.js";
/** 现查跨会话引用服务；服务在但形状不对按缺失处理 */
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
/** 读 HEAD 的超时：本机 git 毫秒级返回，挂住说明目录不可用 */
const HEAD_TIMEOUT_MS = 5_000;
/**
 * 在 `cwd` 里跑一条只读 git 命令，返回裁剪后的 stdout。
 *
 * 不套沙箱包装：策略约束的是写，rev-parse / symbolic-ref 只读。失败、非零退出
 * 或输出为空都返回 undefined，由调用方降级。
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
/**
 * 把 `sessionQuery.listSessions()` 的 `{ header, live }` 记录转成 {@link HostSessionInfo}。
 */
function hostSessionFrom(record) {
    const raw = record;
    const header = raw?.header;
    if (!header || typeof header !== 'object')
        return undefined;
    const id = header['id'];
    if (typeof id !== 'string' || id === '')
        return undefined;
    const info = {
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
    return info;
}
/** 从批量标题结果里取出 (id, title)；失败/缺标题的条目忽略 */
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
 * 读宿主会话摘要里的活跃时间与 blank 标记（Web 侧栏用的是同一份摘要）。
 *
 * sessionController 缺失（非 web 组合包）或读取失败时返回空表：
 * 列表回退成按创建时间排，blank 一律按 false 处理。
 */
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
/**
 * 读可选的 sessionController（只有 web 组合包提供）。
 *
 * 走 `ctx.get` 而不是属性读取：不在 inject 里时 Cordis 代理在属性访问处直接抛
 * `cannot get property "sessionController" without inject`。拿不到就只用
 * sessionQuery / sessionPersistence 的会话摘要（丢排序与 blank）。
 */
function optionalSessionController(ctx) {
    return optionalService(ctx, 'sessionController');
}
/**
 * 读可选的 workspaceRegistry（只有 web 组合包提供）。
 *
 * 同样走 `ctx.get`；拿不到时列表仍按会话目录分组，只是没有工作区名、置顶与归档。
 */
function optionalWorkspaceRegistry(ctx) {
    return optionalService(ctx, 'workspaceRegistry');
}
const COMMAND_CLIP = 500;
/** 部署默认模型选择在宿主服务缺失或返回不可用时的唯一兜底 */
const FALLBACK_DEFAULT_MODEL = { provider: 'deepseek-official', model: 'deepseek-v4-flash' };
/**
 * 从 session log 按 callId 找回被 gate 的命令（审批请求本身不重复携带 arguments）。
 * 对齐 TUI/web 的 `commandOf` 语义；宿主 live session 可能不存在，拿不到只表示
 * 无法回显命令原文，不影响审批继续。
 */
function approvalCommandOf(request) {
    if (request.callId === undefined)
        return undefined;
    const events = request.agent?.session?.snapshotEvents?.();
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
            // 非 JSON，回退到原始字符串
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
function normalizeApprovalRequest(raw) {
    const request = (raw ?? {});
    const sessionId = request.agent?.id;
    const command = approvalCommandOf(request);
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
    /**
     * 每次现读，不在构造期定死：组合包注册服务与插件 apply 是并发的。
     *
     * 构造这一刻服务可能还没提供，存成常量就会把「此刻没有」固化成「整台部署
     * 永远没有」，归档入口再不出现；软依赖一律在使用点现查。
     */
    const registryNow = () => optionalWorkspaceRegistry(ctx);
    /** 按会话 id 取活 agent；拿不到就不假装有会话 */
    const liveAgent = (sessionId) => {
        try {
            return optionalService(ctx, 'agents')?.get(sessionId);
        }
        catch {
            return undefined;
        }
    };
    const liveSession = (sessionId) => liveAgent(sessionId)?.session;
    /** 在事件进入功能层前由宿主层读完图片字节；功能层只认准备好的 blob */
    const prepareEvent = (event) => {
        const attachments = ctx.attachments;
        return createEventImagePreparer(attachments, logger)(event);
    };
    /** 单会话是否建过工作树；投影服务、inspectSession 缺失或读取失败都按查不到处理 */
    const readSessionWorktree = async (sessionId) => {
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
    };
    // 现读而不是建表时定死：forge 组合包可能在插件 apply 之后才注册 worktrees
    const capabilities = () => [
        'sessionEvents(sessionId)',
        'sessionPersistence.stat',
        ...(optionalService(ctx, 'jobs') === undefined ? [] : ['jobs']),
        ...(registryNow() === undefined ? [] : ['workspaceRegistry']),
        ...(optionalService(ctx, 'worktrees') === undefined ? [] : ['worktrees']),
        ...(optionalService(ctx, 'agentTeams') === undefined ? [] : ['agentTeams']),
        ...(typeof optionalSessionController(ctx)?.updateQueue === 'function' ? ['sessionController.updateQueue'] : []),
        'sessionQuery',
        'sessionTitle.rename',
    ];
    /**
     * 调宿主 updateQueue 并归一错误码。
     *
     * 插话与删除共用同一条调用路径；这里只回传宿主错误码，由各动作决定
     * 映射成哪种 reason（删除没有 steer-unavailable 这一档）。
     */
    const updateQueueAction = async (sessionId, itemId, action) => {
        // 现读而非用构造期快照：服务可能在 apply 之后才挂载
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
    /** registry.list() 收窄成纯数据快照；异常降级为空列表 */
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
    return {
        get capabilities() {
            return capabilities();
        },
        sessionEvents(sessionId) {
            const session = liveSession(sessionId);
            return session?.snapshotEvents?.() ?? [];
        },
        async sessionHeader(sessionId) {
            try {
                return (await persistence.stat(sessionId))?.header;
            }
            catch {
                return undefined; // 读不到 preset 不该阻断会话打开，回落到当前 effective preset
            }
        },
        async sessionExists(sessionId) {
            return (await persistence.stat(sessionId)) !== undefined;
        },
        async sessionLog(sessionId) {
            if (typeof query.readSession !== 'function')
                return undefined;
            try {
                const snapshot = await query.readSession(sessionId);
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
        async sessionWorktree(sessionId) {
            return readSessionWorktree(sessionId);
        },
        async sessionWorktrees(ids) {
            const read = await Promise.all(ids.map(async (id) => [id, await readSessionWorktree(id)]));
            const result = new Map();
            for (const [id, created] of read) {
                if (created !== undefined)
                    result.set(id, created);
            }
            return result;
        },
        async attachSessionToWorkspace(sessionId, cwd) {
            const registry = registryNow();
            if (registry === undefined)
                return;
            try {
                // 不传 title：宿主按目录最后一段生成显示名（一般规律）
                const workspace = await registry.create(cwd);
                await workspace.attachSession(sessionId);
                logger?.debug?.(`host adapter: attached session ${sessionId} to workspace ${workspace.path ?? cwd}`);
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
                // list(caller) 也带回未归属的任务，归属在这里再判一次
                return jobs.list(sessionId).filter((job) => job.owner === sessionId && (job.status === 'running' || job.status === 'stopping')).length;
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
                // 一次取全量任务表，按 owner 统计传进来的会话
                const wanted = new Set(sessionIds);
                for (const job of jobs.list()) {
                    if (job.owner === undefined || !wanted.has(job.owner))
                        continue;
                    if (job.status !== 'running' && job.status !== 'stopping')
                        continue;
                    counts.set(job.owner, (counts.get(job.owner) ?? 0) + 1);
                }
            }
            catch (err) {
                logger?.debug?.(`host adapter: jobs.list 失败: ${errorMessage(err)}`);
            }
            return counts;
        },
        killLiveJobs(sessionId) {
            const jobs = optionalService(ctx, 'jobs');
            if (jobs === undefined)
                return 0;
            try {
                let stopped = 0;
                for (const job of jobs.list(sessionId)) {
                    // list(caller) 也带回未归属的任务，归属在这里再判一次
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
                remove: async (sessionId, itemId) => {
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
            };
            return mutation;
        },
        async listSessions() {
            try {
                const [records, meta] = await Promise.all([
                    query.listSessions(),
                    // 使用点现查（与 registryNow 同理）：组合包注册服务与插件 apply 并发，
                    // 构造期取值会把「此刻没有」固化成「永远没有」，列表就永远按创建时间排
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
                // 标题要读日志（每会话一次完整读取），失败只影响该条，绝不影响列表本身
                collectTitles(await query.readTitleSnapshots(ids), titles);
            }
            catch (err) {
                logger?.warn?.(`host adapter: 批量读取会话标题失败: ${errorMessage(err)}`);
            }
            return titles;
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
                return { ok: false, reason: 'unavailable' };
            try {
                // stopActivity：宿主先让 providers 停掉该会话的工作再写归档集，避免
                // 活跃会话被 session-active 拒绝；进程内的 agent 由 manager 先释放
                await registry.archiveSession(sessionId, { stopActivity: true });
                logger?.debug?.(`host adapter: archived session ${sessionId}`);
                return { ok: true };
            }
            catch (err) {
                return archiveFailure(err);
            }
        },
        async unarchiveSession(sessionId) {
            const registry = registryNow();
            if (registry === undefined)
                return { ok: false, reason: 'unavailable' };
            try {
                await registry.unarchiveSession(sessionId);
                logger?.debug?.(`host adapter: unarchived session ${sessionId}`);
                return { ok: true };
            }
            catch (err) {
                return archiveFailure(err);
            }
        },
        archivedSessionIds() {
            return new Set(registryNow()?.archivedSessionIds ?? []);
        },
        pinnedSessionIds() {
            return new Set(registryNow()?.pinnedSessionIds ?? []);
        },
        workspaceRegistry: () => registryNow(),
        onAgentDisposed(handler) {
            ctx.on('agent/disposed', (payload) => {
                const id = payload?.agent?.id;
                if (typeof id === 'string' && id !== '')
                    handler(id);
            }, { global: true });
        },
        onSessionArchived(handler) {
            ctx.on('workspace/session-archived', (payload) => {
                const id = payload?.sessionId;
                if (typeof id === 'string' && id !== '')
                    handler(id);
            }, { global: true });
        },
        onSessionEvent(handler) {
            ctx.on('session/event', (session, event) => {
                const id = session?.header?.id;
                if (typeof id !== 'string' || id === '')
                    return;
                void prepareEvent(event).then((prepared) => {
                    handler(id, prepared);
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
                return handlers.question(normalizeQuestionRequest(req), () => nextFn());
            }, { global: true, prepend: true });
            eventTarget.on('approval/request', (req, next) => {
                const nextFn = next;
                return handlers.approval(normalizeApprovalRequest(req), () => nextFn());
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
        // 软依赖一律现读：组合包注册服务与插件 apply 是并发的
        agentPresets: () => optionalService(ctx, 'agentPresets'),
        sessionReferences() {
            if (sessionReferenceResolverOf(ctx) === undefined)
                return undefined;
            return {
                async translate(sessionId, text) {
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
                snapshot: (sessionId, keys) => {
                    const session = liveSession(sessionId);
                    return session === undefined ? undefined : raw.snapshot(session, keys);
                },
                stateOf: (sessionId, key) => {
                    const session = liveSession(sessionId);
                    return session === undefined ? undefined : raw.stateOf(session, key);
                },
            };
        },
        agentDefaultModel() {
            // 默认模型只有这一处判定：宿主服务在就现读，缺失或读不出有效选择才回落插件默认；
            // 写默认值仍只找宿主服务，拿不到就如实报错。
            return {
                currentSelection: () => {
                    const service = optionalService(ctx, 'agentDefaultModel');
                    if (service !== undefined) {
                        try {
                            const selection = service.currentSelection();
                            if (selection?.provider && selection?.model)
                                return selection;
                        }
                        catch (err) {
                            logger?.warn?.(`host adapter: agentDefaultModel.currentSelection 失败，回落默认模型: ${errorMessage(err)}`);
                        }
                    }
                    return {
                        provider: FALLBACK_DEFAULT_MODEL.provider,
                        model: FALLBACK_DEFAULT_MODEL.model,
                    };
                },
                saveSelection: async (selection) => {
                    const service = optionalService(ctx, 'agentDefaultModel');
                    if (service === undefined)
                        throw new Error('agentDefaultModel service unavailable');
                    await service.saveSelection(selection);
                },
            };
        },
        llm() {
            const service = optionalService(ctx, 'llm');
            if (service === undefined)
                throw new Error('llm service unavailable');
            return service;
        },
    };
}
/**
 * 把标题服务抛出的错误归一成改名结果。
 *
 * 类名判定（不用 instanceof）与归档一致：宿主可能装了同一个包的另一个副本。
 * 会话已关闭时宿主的报错文本不统一，按关键字识别成 `not-live`，让调用方给出
 * 「会话已关闭」这类可读提示，而不是把原始英文抛给用户。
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
 * 把 registry 抛出的错误归一成归档结果。
 *
 * 识别按 `name` 而不是 instanceof：dsh-workspace 可能被宿主装成另一个副本，
 * 跨副本的 instanceof 恒假，按类名判定才稳。`message` 只带宿主原文，失败文案由功能层拼。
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