import { basename, isAbsolute, resolve } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import type { Logger } from '../../types.ts';
import type { SessionPrefs } from './prefs.ts';
import type { HostPort, HostWorkspaceTargetLookup } from '../host-port.ts';
import { cleanInline, clip } from '../format/inline.ts';
import type { WorkspaceDetail, WorkspaceInfo, ChangeWorkspaceOutcome } from './types.ts';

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

const PRINT_MAX = 28;

/** 回执里的工作区标签：标题在前、短 id 在后；未做成入口的短 id 包行内代码，取不到标题只留短 id。 */
export function workspaceReceiptLabel(
  info: { title: string; shortId?: string; path: string },
  options: { quoteTitle?: boolean; titleMax?: number } = {},
): string {
  const cleaned = cleanInline(info.title);
  const clipped = cleaned === '' || options.titleMax === undefined ? cleaned : clip(cleaned, options.titleMax);
  const title = clipped === '' || options.quoteTitle !== true ? clipped : `「${clipped}」`;
  const short = info.shortId === undefined ? '' : `\`${info.shortId}\``;
  if (title !== '' && short !== '') return `${title} · ${short}`;
  if (title !== '') return title;
  if (short !== '') return short;
  return `\`${cleanInline(info.path)}\``;
}

export type WorkspaceTargetFailure =
  | { ok: false; reason: 'ambiguous'; matches: string[] }
  | { ok: false; reason: 'too-short'; arg: string }
  | { ok: false; reason: 'not-found'; arg: string };

/** 宿主解析失败后换成路径口径，供调用方展示。 */
export function workspaceTargetFailureFromHost(
  host: Pick<HostPort, 'workspaceList'>,
  failure: Extract<HostWorkspaceTargetLookup, { ok: false }>,
): WorkspaceTargetFailure {
  if (failure.reason === 'ambiguous') {
    const ids = new Set(failure.matches ?? []);
    const matches = host.workspaceList()
      .filter((workspace) => workspace.path !== '' && ids.has(workspace.id))
      .map((workspace) => workspace.path);
    return { ok: false, reason: 'ambiguous', matches };
  }
  if (failure.reason === 'too-short') return { ok: false, reason: 'too-short', arg: failure.input };
  return { ok: false, reason: 'not-found', arg: failure.input };
}

function safeArg(raw: string): string {
  const cleaned = cleanInline(raw);
  return cleaned === '' ? '—' : clip(cleaned, PRINT_MAX);
}

/** 失败原因只写事实，不带下一步建议；`/new --dir`、`/new <工作区>` 与 `/sessions pin` 共用这套文案。 */
export function workspaceTargetFailureText(
  failure: WorkspaceTargetFailure | { ok: false; reason: 'missing'; path: string } | { ok: false; reason: 'not-absolute'; arg: string },
): string {
  switch (failure.reason) {
    case 'missing':
      return `路径不存在或不是目录: \`${failure.path}\``;
    case 'ambiguous':
      return `工作区短 id 匹配到 ${failure.matches.length} 个工作区，多写几位再试`;
    case 'too-short':
      return `工作区短 id 位数不足: \`${safeArg(failure.arg)}\``;
    case 'not-found':
      return `没有匹配的工作区: \`${safeArg(failure.arg)}\``;
    case 'not-absolute':
      return '只支持绝对路径: `/new --dir D:\\项目\\目录`';
  }
}

export class SessionWorkspace {
  private chatDir: string;

  constructor(
    private readonly host: Pick<
      HostPort,
      'defaultWorkspacePath' | 'workspaceList' | 'isWorkspaceTarget' | 'resolveWorkspaceTarget'
    >,
    private readonly prefs: SessionPrefs,
    private readonly chatKey: () => string,
    fallbackWorkspacePath: string,
    _logger: Logger,
  ) {
    this.chatDir = this.host.defaultWorkspacePath() ?? fallbackWorkspacePath;
    const savedDir = this.prefs.getDirectory(this.chatKey());
    if (savedDir !== undefined && isDirectory(savedDir)) this.chatDir = savedDir;
  }

  chatDirectory(): string {
    return this.chatDir;
  }

  setChatDir(directory: string): void {
    if (this.chatDir === directory) return;
    this.chatDir = directory;
    this.prefs.setDirectory(this.chatKey(), directory);
  }

  workspaceInfoOf(directory: string): WorkspaceDetail {
    const info = this.host.workspaceList().find((item) => samePath(item.path, directory));
    if (info) {
      return {
        id: info.id,
        shortId: info.id,
        title: info.title,
        path: info.path,
        missing: !isDirectory(info.path),
      };
    }
    return { title: basename(directory), path: directory, missing: !isDirectory(directory) };
  }

  listWorkspaceInfos(): WorkspaceInfo[] {
    return this.host.workspaceList().map((item) => ({
      id: item.id,
      shortId: item.id,
      title: item.title,
      path: item.path,
      missing: !isDirectory(item.path),
    }));
  }

  /** `--dir` 只表示工作目录：必须是已存在的绝对目录，原样使用，不折到主仓库根也不认短 id。 */
  resolveDirectory(arg: string): ChangeWorkspaceOutcome {
    const target = arg.trim();
    if (target === '') return { ok: false, reason: 'not-found', arg: target };
    if (!isAbsolute(target)) return { ok: false, reason: 'not-absolute', arg: target };
    const path = resolve(target);
    if (!isDirectory(path)) return { ok: false, reason: 'missing', path };
    const existing = this.listWorkspaceInfos().find((info) => info.path !== '' && samePath(info.path, path));
    return {
      ok: true,
      title: existing?.title ?? basename(path),
      ...(existing === undefined ? {} : { shortId: existing.shortId }),
      path,
      isNew: existing === undefined,
    };
  }

  /** 命中登记工作区后目录必须存在。 */
  resolveWorkspace(arg: string): ChangeWorkspaceOutcome {
    const resolved = this.resolveWorkspaceTargetInfo(arg);
    if (!resolved.ok) return resolved;
    if (resolved.info.missing) return { ok: false, reason: 'missing', path: resolved.info.path };
    return {
      ok: true,
      title: resolved.info.title,
      shortId: resolved.info.shortId,
      path: resolved.info.path,
      isNew: false,
    };
  }

  /** 只按宿主解析结果命中登记工作区；目录是否存在由调用方决定是否拒绝。 */
  resolveWorkspaceTargetInfo(
    arg: string,
  ): { ok: true; info: WorkspaceInfo } | WorkspaceTargetFailure {
    const target = arg.trim();
    if (target === '') return { ok: false, reason: 'not-found', arg: target };
    const resolved = this.host.resolveWorkspaceTarget(target);
    if (!resolved.ok) return workspaceTargetFailureFromHost(this.host, resolved);
    const workspace = resolved.workspace;
    return {
      ok: true,
      info: {
        id: workspace.id,
        shortId: workspace.id,
        title: workspace.title,
        path: workspace.path,
        missing: !isDirectory(workspace.path),
      },
    };
  }

  isWorkspaceTarget(raw: string): boolean {
    return this.host.isWorkspaceTarget(raw);
  }

  async changeChatDirectory(arg: string, logger: Logger): Promise<ChangeWorkspaceOutcome> {
    const resolved = this.resolveDirectory(arg);
    if (!resolved.ok) return resolved;
    this.setChatDir(resolved.path);
    logger.info(`chat directory changed: dir=${resolved.path}`);
    return resolved;
  }

  setWorkspacePinned(workspaceId: string, pinned: boolean): void {
    this.prefs.setWorkspacePinned(workspaceId, pinned);
  }
}
