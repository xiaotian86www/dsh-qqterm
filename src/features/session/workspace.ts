import { basename, isAbsolute, resolve } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import type { Logger } from '../../types.ts';
import type { SessionPrefs } from './prefs.ts';
import type { HostPort } from '../host-port.ts';
import type { WorkspaceInfo, ChangeWorkspaceOutcome } from './types.ts';
import { worktreeSourceRoot } from './worktree.ts';

/** 存在的路径取物理路径（宿主主目录是 realpath），不存在时按字面 resolve */
function canonicalPath(path: string): string {
  let value = path;
  try {
    value = realpathSync.native(path);
  } catch {
    // 路径不存在或不可读：保持字面值，由调用方按普通比较处理
  }
  return resolve(value).replace(/[\\/]+$/, '');
}

export function samePath(a: string, b: string): boolean {
  if (a === '' || b === '') return false;
  const left = canonicalPath(a);
  const right = canonicalPath(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function isDirectory(path: string): boolean {
  if (path === '') return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function matchWorkspace(
  workspaces: readonly WorkspaceInfo[],
  raw: string,
): { workspace: WorkspaceInfo } | { error: ChangeWorkspaceOutcome } {
  const needle = raw.toLowerCase();
  const namesOf = (item: WorkspaceInfo): string[] => [
    item.title.toLowerCase(),
    basename(item.path).toLowerCase(),
  ];
  const exact = workspaces.filter((item) => namesOf(item).includes(needle));
  const candidates = exact.length > 0
    ? exact
    : workspaces.filter((item) => namesOf(item).some((name) => name.startsWith(needle)));
  const [only] = candidates;
  if (candidates.length === 1 && only) return { workspace: only };
  if (candidates.length > 1) {
    return {
      error: { ok: false, reason: 'ambiguous', matches: candidates.map((item) => item.title) },
    };
  }
  return { error: { ok: false, reason: 'not-found', arg: raw } };
}

export class SessionWorkspace {
  private chatDir: string;

  constructor(
    private readonly host: Pick<HostPort, 'defaultWorkspacePath' | 'workspaceList' | 'workspaceRegistry'>,
    private readonly prefs: SessionPrefs,
    private readonly chatKey: () => string,
    fallbackWorkspacePath: string,
    _logger: Logger,
  ) {
    this.chatDir = this.host.defaultWorkspacePath() ?? fallbackWorkspacePath;
    const savedDir = this.prefs.getDirectory(this.chatKey());
    if (savedDir !== undefined && isDirectory(savedDir)) {
      this.chatDir = this.workspaceDirOf(savedDir);
      if (this.chatDir !== savedDir) this.prefs.setDirectory(this.chatKey(), this.chatDir);
    }
  }

  chatDirectory(): string {
    return this.chatDir;
  }

  workspaceDirOf(directory: string): string {
    return worktreeSourceRoot(directory) ?? directory;
  }

  setChatDir(directory: string): void {
    if (this.chatDir === directory) return;
    this.chatDir = directory;
    this.prefs.setDirectory(this.chatKey(), directory);
  }

  workspaceInfoOf(directory: string): { title: string; path: string; missing: boolean } {
    const info = this.host.workspaceList().find((item) => samePath(item.path, directory));
    if (info) return { title: info.title, path: info.path, missing: !isDirectory(info.path) };
    const title = this.workspaceRegistryAvailable() ? basename(directory) : '';
    return { title, path: directory, missing: !isDirectory(directory) };
  }

  workspaceRegistryAvailable(): boolean {
    return this.host.workspaceRegistry() !== undefined;
  }

  listWorkspaceInfos(): WorkspaceInfo[] {
    return this.host.workspaceList().map((item) => ({
      title: item.title,
      path: item.path,
      missing: !isDirectory(item.path),
    }));
  }

  resolveWorkspace(arg: string): ChangeWorkspaceOutcome {
    const target = arg.trim();
    if (target === '') return { ok: false, reason: 'not-found', arg: target };
    let path: string;
    let title: string;
    let isNew = false;
    if (isAbsolute(target)) {
      path = this.workspaceDirOf(resolve(target));
      const known = this.listWorkspaceInfos().find((item) => samePath(item.path, path));
      title = known?.title ?? basename(path);
      isNew = known === undefined;
    } else if (!this.workspaceRegistryAvailable()) {
      return { ok: false, reason: 'unavailable', arg: target };
    } else {
      const picked = matchWorkspace(this.listWorkspaceInfos(), target);
      if ('error' in picked) return picked.error;
      path = picked.workspace.path;
      title = picked.workspace.title;
    }
    if (!isDirectory(path)) return { ok: false, reason: 'missing', path };
    return { ok: true, title, path, isNew };
  }

  async changeChatWorkspace(arg: string, logger: Logger): Promise<ChangeWorkspaceOutcome> {
    const resolved = this.resolveWorkspace(arg);
    if (!resolved.ok) return resolved;
    this.setChatDir(resolved.path);
    logger.info(`chat workspace changed: dir=${resolved.path}`);
    return resolved;
  }

  setWorkspacePinned(workspaceId: string, pinned: boolean): void {
    this.prefs.setWorkspacePinned(workspaceId, pinned);
  }
}
