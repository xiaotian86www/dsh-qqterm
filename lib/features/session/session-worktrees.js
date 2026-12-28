import { existsSync } from 'node:fs';
import { errorMessage } from "../../errors.js";
import { mainRepositoryRoot, WORKTREE_TIMEOUT_MS, WorktreeError, worktreeFailureText, } from "./worktree.js";
import { samePath } from "./workspace.js";
export class SessionWorktrees {
    host;
    projections;
    logger;
    constructor(host, projections, logger) {
        this.host = host;
        this.projections = projections;
        this.logger = logger;
    }
    available() {
        return this.host.worktrees() !== undefined;
    }
    teamsAvailable() {
        return this.host.agentTeams() !== undefined;
    }
    availableAt(directory) {
        if (!this.available())
            return true;
        return mainRepositoryRoot(directory) !== undefined;
    }
    /** 工作区挂载与建树都以会话创建时的 header.cwd 为准，不跟运行目录 */
    headerCwd(agent) {
        const header = agent.session?.header;
        return typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined;
    }
    base(directory, wanted) {
        if (!wanted)
            return undefined;
        if (!this.available())
            return undefined;
        return mainRepositoryRoot(directory);
    }
    async headFor(directory) {
        const head = await this.host.headOf(directory);
        if (head === undefined) {
            this.logger.warn(`worktree base unreadable: directory=${directory}`);
            throw new WorktreeError('base', '没能读到当前分支的提交');
        }
        return head;
    }
    creations(agent) {
        try {
            const state = this.projections().projection(agent.id, 'worktree');
            return Array.isArray(state?.created) ? state.created : [];
        }
        catch (err) {
            this.logger.debug(`worktree projection unavailable: ${errorMessage(err)}`);
            return [];
        }
    }
    async restore(agent, directory) {
        const worktrees = this.host.worktrees();
        if (worktrees === undefined)
            return directory;
        const creation = this.creations(agent).find((entry) => entry.owned)?.worktree;
        if (creation === undefined || existsSync(creation.path))
            return directory;
        if (!samePath(directory, creation.path))
            return directory;
        try {
            const restored = await worktrees.restore(agent.id, creation, AbortSignal.timeout(WORKTREE_TIMEOUT_MS));
            this.logger.info(`restored worktree: path=${restored.path} branchRecreated=${restored.branchRecreated}`);
            return restored.path;
        }
        catch (err) {
            this.logger.warn(`worktree restore failed: ${errorMessage(err)}`);
            throw new WorktreeError('restore', worktreeFailureText(err), err);
        }
    }
    of(record) {
        const creations = this.creations(record.agent);
        if (creations.length === 0)
            return undefined;
        const current = this.host.sessionDirectory(record.sessionId);
        const match = current === undefined
            ? undefined
            : creations.find((entry) => samePath(entry.worktree.path, current));
        const picked = (match ?? creations[creations.length - 1])?.worktree;
        return picked === undefined
            ? undefined
            : { branch: picked.branch, baseCommit: picked.baseCommit, path: picked.path };
    }
    /** 团队模式读会话日志投影，不依赖当前 agentTeams 服务是否可用 */
    teamEnabled(record) {
        try {
            const state = this.projections().projection(record.sessionId, 'agentTeam');
            if (state === undefined)
                return undefined;
            return state.enabled === true;
        }
        catch (err) {
            this.logger.debug(`team projection unavailable: ${errorMessage(err)}`);
            return undefined;
        }
    }
    has(record) {
        return this.creations(record.agent).length > 0;
    }
    /** 切换失败不回滚会话，原因交给调用方告知 */
    async setTeamEnabled(agent, enabled, key) {
        const teams = this.host.agentTeams();
        if (teams === undefined)
            return '团队服务不可用';
        try {
            await teams.setEnabled(agent.id, enabled);
            this.logger.info(`team mode ${enabled ? 'enabled' : 'disabled'}: key=${key}`);
            return undefined;
        }
        catch (err) {
            const message = errorMessage(err);
            this.logger.warn(`team mode switch failed: key=${key} ${message}`);
            return message;
        }
    }
}
//# sourceMappingURL=session-worktrees.js.map