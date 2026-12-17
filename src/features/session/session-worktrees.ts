import { existsSync } from 'node:fs';
import type { DshAgent, SessionRecord, WorktreeInfo } from './types.ts';
import type { CreatedWorktreeLike, HostPort, SessionProjectionsLike } from '../host-port.ts';
import type { Logger } from '../../types.ts';
import {
  mainRepositoryRoot,
  WORKTREE_TIMEOUT_MS,
  WorktreeError,
  worktreeFailureText,
} from './worktree.ts';
import { samePath } from './workspace.ts';

/** 会话创建过的一棵检出（宿主 worktree 投影的一项） */
interface WorktreeCreationLike {
  worktree: CreatedWorktreeLike;
  owned: boolean;
}

/** 宿主 worktree projection 的状态（键 'worktree'） */
interface WorktreeProjectionLike {
  created?: readonly WorktreeCreationLike[];
}

/** 工作树 / 团队在会话日志里的投影；不持有会话记录，也不决定会话生命周期 */
export class SessionWorktrees {
  constructor(
    private readonly host: Pick<HostPort, 'worktrees' | 'headOf' | 'sessionDirectory' | 'agentTeams'>,
    private readonly projections: () => SessionProjectionsLike,
    private readonly logger: Logger,
  ) {}

  available(): boolean {
    return this.host.worktrees() !== undefined;
  }

  teamsAvailable(): boolean {
    return this.host.agentTeams() !== undefined;
  }

  /** 建树预检：目录不在任何 Git 仓库里时不算可建树 */
  availableAt(directory: string): boolean {
    if (!this.available()) return true;
    return mainRepositoryRoot(directory) !== undefined;
  }

  /** 会话创建时的目录（= header.cwd），工作区挂载与建树都按它算 */
  headerCwd(agent: DshAgent): string | undefined {
    const header = (agent.session as { header?: { cwd?: unknown } } | undefined)?.header;
    return typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined;
  }

  /** 新会话要不要开在工作树里：要就返回建树的基点（主仓库根） */
  base(directory: string, wanted: boolean): string | undefined {
    if (!wanted) return undefined;
    if (!this.available()) return undefined;
    return mainRepositoryRoot(directory);
  }

  /** 读 chatDir 的 HEAD 提交；读不到就建不了树，本次会话不创建 */
  async headFor(directory: string): Promise<{ commit: string; branch?: string }> {
    const head = await this.host.headOf(directory);
    if (head === undefined) {
      this.logger.warn(`worktree base unreadable: directory=${directory}`);
      throw new WorktreeError('base', '没能读到当前分支的提交');
    }
    return head;
  }

  /** 会话日志里的工作树投影（创建顺序）；没有该投影返回空数组 */
  creations(agent: DshAgent): readonly WorktreeCreationLike[] {
    try {
      const state = this.projections().stateOf(agent.id, 'worktree') as WorktreeProjectionLike | undefined;
      return Array.isArray(state?.created) ? state.created : [];
    } catch (err) {
      this.logger.debug(`worktree projection unavailable: ${errorMessage(err)}`);
      return [];
    }
  }

  /** 恢复会话的工作目录：树被归档清理删掉时就地重建 */
  async restore(agent: DshAgent, directory: string): Promise<string> {
    const worktrees = this.host.worktrees();
    if (worktrees === undefined) return directory;
    const creation = this.creations(agent).find((entry) => entry.owned)?.worktree;
    if (creation === undefined || existsSync(creation.path)) return directory;
    if (!samePath(directory, creation.path)) return directory;
    try {
      const restored = await worktrees.restore(
        agent.id,
        creation,
        AbortSignal.timeout(WORKTREE_TIMEOUT_MS),
      );
      this.logger.info(`restored worktree: path=${restored.path} branchRecreated=${restored.branchRecreated}`);
      return restored.path;
    } catch (err) {
      this.logger.warn(`worktree restore failed: ${errorMessage(err)}`);
      throw new WorktreeError('restore', worktreeFailureText(err), err);
    }
  }

  /** 会话所在的工作树（/status 用）；没有投影返回 undefined */
  of(record: SessionRecord): WorktreeInfo | undefined {
    const creations = this.creations(record.agent);
    if (creations.length === 0) return undefined;
    const current = this.host.sessionDirectory(record.sessionId);
    const match = current === undefined
      ? undefined
      : creations.find((entry) => samePath(entry.worktree.path, current));
    const picked = (match ?? creations[creations.length - 1])?.worktree;
    return picked === undefined
      ? undefined
      : { branch: picked.branch, baseCommit: picked.baseCommit, path: picked.path };
  }

  /** 会话是否在团队模式（/status 用）：读会话日志投影，不依赖 agentTeams 服务 */
  teamEnabled(record: SessionRecord): boolean | undefined {
    try {
      const state = this.projections().stateOf(record.sessionId, 'agentTeam') as
        | { enabled?: boolean }
        | undefined;
      if (state === undefined) return undefined;
      return state.enabled === true;
    } catch (err) {
      this.logger.debug(`team projection unavailable: ${errorMessage(err)}`);
      return undefined;
    }
  }

  /** 已获取会话有没有工作树（归档回执用）；冷会话查不到，按没有处理 */
  has(record: SessionRecord): boolean {
    return this.creations(record.agent).length > 0;
  }

  /** 让刚建好的会话进入团队模式（/new --team）；失败不回滚会话 */
  async enableTeam(agent: DshAgent, key: string): Promise<string | undefined> {
    const teams = this.host.agentTeams();
    if (teams === undefined) return '团队服务不可用';
    try {
      await teams.setEnabled(agent.id, true);
      this.logger.info(`team mode enabled: key=${key}`);
      return undefined;
    } catch (err) {
      const message = errorMessage(err);
      this.logger.warn(`team enable failed: key=${key} ${message}`);
      return message;
    }
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
