import { existsSync } from 'node:fs';
import type { SessionHandle, SessionRecord, WorktreeInfo } from './types.ts';
import type { HostPort, SessionWorktreeCreation } from '../host-port.ts';
import type { Logger } from '../../types.ts';
import { errorMessage } from '../../errors.ts';
import {
  mainRepositoryRoot,
  WORKTREE_TIMEOUT_MS,
  WorktreeError,
  worktreeFailureText,
} from './worktree.ts';
import { samePath } from './workspace.ts';

export class SessionWorktrees {
  constructor(
    private readonly host: Pick<
      HostPort,
      'worktrees' | 'headOf' | 'sessionDirectory' | 'agentTeams'
      | 'sessionWorktreeCreations' | 'sessionTeamEnabled'
    >,
    private readonly logger: Logger,
  ) {}

  available(): boolean {
    return this.host.worktrees() !== undefined;
  }

  teamsAvailable(): boolean {
    return this.host.agentTeams() !== undefined;
  }

  availableAt(directory: string): boolean {
    if (!this.available()) return true;
    return mainRepositoryRoot(directory) !== undefined;
  }

  /** 工作区挂载与建树都以会话创建时的 header.cwd 为准，不跟运行目录 */
  headerCwd(agent: SessionHandle): string | undefined {
    return typeof agent.cwd === 'string' && agent.cwd !== '' ? agent.cwd : undefined;
  }

  base(directory: string, wanted: boolean): string | undefined {
    if (!wanted) return undefined;
    if (!this.available()) return undefined;
    return mainRepositoryRoot(directory);
  }

  async headFor(directory: string): Promise<{ commit: string; branch?: string }> {
    const head = await this.host.headOf(directory);
    if (head === undefined) {
      this.logger.warn(`worktree base unreadable: directory=${directory}`);
      throw new WorktreeError('base', '没能读到当前分支的提交');
    }
    return head;
  }

  creations(agent: SessionHandle): readonly SessionWorktreeCreation[] {
    try {
      return this.host.sessionWorktreeCreations(agent.id);
    } catch (err) {
      this.logger.debug(`worktree projection unavailable: ${errorMessage(err)}`);
      return [];
    }
  }

  async restore(agent: SessionHandle, directory: string): Promise<string> {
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

  /** 团队模式读会话日志投影，不依赖当前 agentTeams 服务是否可用 */
  teamEnabled(record: SessionRecord): boolean | undefined {
    try {
      return this.host.sessionTeamEnabled(record.sessionId);
    } catch (err) {
      this.logger.debug(`team projection unavailable: ${errorMessage(err)}`);
      return undefined;
    }
  }

  has(record: SessionRecord): boolean {
    return this.creations(record.agent).length > 0;
  }

  /** 切换失败不回滚会话，原因交给调用方告知 */
  async setTeamEnabled(agent: SessionHandle, enabled: boolean, key: string): Promise<string | undefined> {
    const teams = this.host.agentTeams();
    if (teams === undefined) return '团队服务不可用';
    try {
      await teams.setEnabled(agent.id, enabled);
      this.logger.info(`team mode ${enabled ? 'enabled' : 'disabled'}: key=${key}`);
      return undefined;
    } catch (err) {
      const message = errorMessage(err);
      this.logger.warn(`team mode switch failed: key=${key} ${message}`);
      return message;
    }
  }
}
