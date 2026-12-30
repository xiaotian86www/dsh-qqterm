import { isDirectory } from "./workspace.js";
import { errorMessage } from "../../errors.js";
function runningDescendantCount(rootId, agents) {
    let count = 0;
    for (const agent of agents.list()) {
        if (agent.status !== 'running')
            continue;
        const visited = new Set([agent.id]);
        let header = agent.session.header;
        while (header?.origin === 'subagent' && header.parentSession !== undefined) {
            const parentId = header.parentSession;
            if (parentId === rootId) {
                count += 1;
                break;
            }
            if (visited.has(parentId))
                break;
            visited.add(parentId);
            header = agents.get(parentId)?.session.header;
        }
    }
    return count;
}
export class SessionListing {
    host;
    agents;
    prefs;
    worktrees;
    logger;
    ctx;
    constructor(host, agents, prefs, worktrees, logger, ctx) {
        this.host = host;
        this.agents = agents;
        this.prefs = prefs;
        this.worktrees = worktrees;
        this.logger = logger;
        this.ctx = ctx;
    }
    /** 与 Web 列表同一口径：子会话不列出，blank 只留当前打开的一个 */
    async listVisibleSessions() {
        const currentId = this.ctx.currentSessionId(this.ctx.sessionKey());
        const all = await this.host.listSessions();
        return all
            .filter((session) => session.origin !== 'subagent')
            .filter((session) => session.live || session.cwd !== undefined)
            .filter((session) => !session.blank || session.id === currentId);
    }
    /** 分组只认 registry 的 `sessionIds` 记账；记账之外（哪怕 cwd 落在某个工作区）一律进「未分组」 */
    async listWorkspaceGroups() {
        const key = this.ctx.sessionKey();
        const currentId = this.ctx.currentSessionId(key);
        const archived = this.host.archivedSessionIds();
        const pinned = this.host.pinnedSessionIds();
        const workspacePinList = this.prefs.getWorkspacePins();
        const workspacePins = new Set(workspacePinList);
        const pinRank = new Map(workspacePinList.map((id, index) => [id, index]));
        /** 置顶组按最近置顶在前，其余保持宿主顺序 */
        const withPinsFirst = (list) => list
            .map((group, index) => ({ group, index }))
            .sort((left, right) => {
            const leftRank = left.group.pinned ? pinRank.get(left.group.id) ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
            const rightRank = right.group.pinned ? pinRank.get(right.group.id) ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
            return (leftRank - rightRank) || (left.index - right.index);
        })
            .map(({ group }) => group);
        const sessions = (await this.listVisibleSessions())
            .sort((a, b) => (b.updatedAt - a.updatedAt) || (a.id < b.id ? -1 : 1));
        const ids = sessions.map((session) => session.id);
        const liveJobs = await this.loadLiveJobCounts(ids.filter((id) => this.ctx.recordOf(id) !== undefined));
        const asEntry = (session, workspace) => {
            const record = this.ctx.recordOf(session.id);
            return {
                id: session.id,
                // 宿主摘要已带回来的投影值直接沿用，fillSessionDetails 只补缺的，不再为已展示行读日志
                ...(session.title === undefined ? {} : { title: session.title }),
                ...(session.worktree === undefined ? {} : { worktree: session.worktree }),
                createdAt: session.createdAt,
                updatedAt: session.updatedAt,
                current: session.id === currentId,
                live: session.live,
                running: record?.agent.status === 'running',
                liveJobs: liveJobs.get(session.id) ?? 0,
                runningChildren: runningDescendantCount(session.id, this.agents),
                isSeeded: session.isSeeded,
                archived: archived.has(session.id),
                workspace,
            };
        };
        if (!this.ctx.workspaceRegistryAvailable()) {
            const groups = [];
            const byPath = new Map();
            for (const session of sessions) {
                const dir = (session.cwd ?? '').trim();
                // Windows 大小写不敏感；其它平台保留原样，避免合并仅大小写不同的目录
                const folded = process.platform === 'win32' ? dir.toLowerCase() : dir;
                const key = dir === '' ? 'ungrouped' : `path:${folded}`;
                let group = byPath.get(key);
                if (group === undefined) {
                    group = dir === ''
                        ? { id: 'ungrouped', title: '未分组', path: '', missing: false, sessions: [] }
                        : { id: key, title: '', path: dir, missing: !isDirectory(dir), sessions: [], pinned: workspacePins.has(key) };
                    byPath.set(key, group);
                    groups.push(group);
                }
                group.sessions.push(asEntry(session, group.title));
            }
            return withPinsFirst(groups);
        }
        const byId = new Map(sessions.map((session) => [session.id, session]));
        const pinOrder = [...pinned];
        const orderOf = (id) => {
            const pinnedAt = pinOrder.indexOf(id);
            return pinnedAt === -1 ? Number.MAX_SAFE_INTEGER : pinnedAt;
        };
        const groups = [];
        const consumed = new Set();
        for (const workspace of this.host.workspaceList()) {
            const merged = workspace.sessionIds
                .filter((id) => !consumed.has(id))
                .map((id) => byId.get(id))
                .filter((session) => session !== undefined);
            for (const session of merged)
                consumed.add(session.id);
            merged.sort((left, right) => {
                const pin = orderOf(left.id) - orderOf(right.id);
                if (pin !== 0)
                    return pin;
                const recency = right.updatedAt - left.updatedAt;
                return recency !== 0 ? recency : left.id < right.id ? -1 : 1;
            });
            groups.push({
                id: workspace.id,
                title: workspace.title,
                path: workspace.path,
                missing: !isDirectory(workspace.path),
                sessions: merged.map((session) => asEntry(session, workspace.title)),
                pinned: workspacePins.has(workspace.id),
            });
        }
        const ungrouped = sessions.filter((session) => !consumed.has(session.id));
        if (ungrouped.length > 0) {
            groups.push({
                id: 'ungrouped',
                title: '未分组',
                path: '',
                missing: false,
                sessions: ungrouped.map((session) => asEntry(session, '未分组')),
            });
        }
        return withPinsFirst(groups);
    }
    async fillSessionTitles(entries) {
        const missing = entries.filter((entry) => entry.title === undefined);
        if (missing.length === 0)
            return;
        const titles = await this.loadSessionTitles(missing.map((entry) => entry.id));
        for (const entry of missing) {
            const title = titles.get(entry.id);
            if (title !== undefined)
                entry.title = title;
        }
    }
    /** 摘要没带标题或工作树标记时才读日志，且只在命令算定当前页后补缺，避免为不展示的行付代价 */
    async fillSessionDetails(entries) {
        const titleIds = entries.filter((entry) => entry.title === undefined).map((entry) => entry.id);
        const worktreeIds = entries.filter((entry) => entry.worktree === undefined).map((entry) => entry.id);
        if (titleIds.length === 0 && worktreeIds.length === 0)
            return;
        const [titles, worktrees] = await Promise.all([
            titleIds.length === 0 ? new Map() : this.loadSessionTitles(titleIds),
            worktreeIds.length === 0 ? new Map() : this.loadSessionWorktrees(worktreeIds),
        ]);
        for (const entry of entries) {
            const title = titles.get(entry.id);
            if (entry.title === undefined && title !== undefined)
                entry.title = title;
            const worktree = worktrees.get(entry.id);
            if (entry.worktree === undefined && worktree !== undefined)
                entry.worktree = worktree;
        }
    }
    async loadSessionTitles(ids) {
        if (ids.length === 0)
            return new Map();
        try {
            return await this.host.sessionTitles(ids);
        }
        catch (err) {
            this.logger.warn(`session titles batch failed: ${errorMessage(err)}`);
            return new Map();
        }
    }
    /** 已获取会话读进程内投影，冷会话问宿主；查不到就不标 */
    async loadSessionWorktrees(ids) {
        const result = new Map();
        const pending = [];
        for (const id of ids) {
            const record = this.ctx.recordOf(id);
            if (record !== undefined) {
                result.set(id, this.worktrees.creations(record.agent).length > 0);
            }
            else {
                pending.push(id);
            }
        }
        if (pending.length === 0)
            return result;
        try {
            const found = await this.host.sessionWorktrees(pending);
            for (const [id, value] of found)
                result.set(id, value);
        }
        catch (err) {
            this.logger.warn(`session worktrees batch failed: ${errorMessage(err)}`);
        }
        return result;
    }
    /** 会话名下的后台任务数；读不到按 0 处理（不标 ⏳） */
    loadLiveJobCounts(ids) {
        const counts = new Map();
        if (ids.length === 0)
            return counts;
        try {
            const found = this.host.liveJobCounts(ids);
            for (const id of ids)
                counts.set(id, found.get(id) ?? 0);
        }
        catch (err) {
            this.logger.warn(`live job counts batch failed: ${errorMessage(err)}`);
        }
        return counts;
    }
}
//# sourceMappingURL=session-listing.js.map