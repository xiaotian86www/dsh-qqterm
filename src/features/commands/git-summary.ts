import { statSync } from 'node:fs';
import { join } from 'node:path';
import { actionRow, commandLinkRaw } from '../format/inline.ts';
import { diffCommandFor, getCommandFor } from '../file-links.ts';
import { pageLinks, pageSlice } from './paging.ts';
import { changeKind, type ChangeKind, type ChangedFile, type WorktreeState } from './git-status.ts';

/** 回执链接的会话作用域：只有目标在该会话此刻的工作目录内且能安全相对化时才带会话短 id 与相对路径 */
export interface GitSummarySession {
  id: string;
  directory: string;
}

export interface GitSummaryOptions {
  /** 最多列多少个文件（小于 1 按 1 处理） */
  maxFiles: number;
  /** 首行标题；缺省是「📝 N 个文件有改动」 */
  header?: string;
  /** 该绝对路径是不是可发送的普通文件；默认查文件系统 */
  isFile?(absolute: string): boolean;
  /** 当前会话或 `/diff s:<会话>` 的会话；给了才把路径与完整文件链接带上会话 */
  session?: GitSummarySession;
  /** 给页码时按页列出全部文件并给翻页条；不给时沿用 maxFiles 截断 */
  page?: number;
  /** 每页文件数；缺省用 maxFiles */
  pageSize?: number;
  /** 翻页条里生成跳转命令 */
  pageCommand?: (page: number) => string;
}

function isRegularFile(absolute: string): boolean {
  try {
    return statSync(absolute).isFile();
  } catch {
    return false;
  }
}

const CHANGE_LETTER: Record<ChangeKind, string> = {
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  modified: 'M',
};

export interface ChangeLine {
  path: string;
  absolute: string;
  kind: ChangeKind;
  from?: string;
}

/** 单文件回执与改动清单共用这一行，两处不各写一套。 */
export function renderChangeLine(
  line: ChangeLine,
  isFile: (absolute: string) => boolean = isRegularFile,
  session?: GitSummarySession,
): string {
  const label = line.kind === 'renamed' && line.from !== undefined
    ? `${line.path}（原 ${line.from}）`
    : line.path;
  const parts = [commandLinkRaw(
    diffCommandFor(line.absolute, session?.directory, session?.id),
    label,
  )];
  if (line.kind !== 'deleted' && isFile(line.absolute)) {
    const command = getCommandFor(line.absolute, session?.directory, session?.id);
    parts.push(commandLinkRaw(command, '完整文件'));
  }
  return `${CHANGE_LETTER[line.kind]} ${parts.join('  ')}`;
}

function renderLine(
  root: string,
  file: ChangedFile,
  isFile: (absolute: string) => boolean,
  session?: GitSummarySession,
): string {
  return renderChangeLine({
    path: file.path,
    absolute: join(root, file.path),
    kind: changeKind(file),
    from: file.from,
  }, isFile, session);
}

/** 没有改动返回 undefined（调用方据此不发消息）。 */
export function renderGitSummary(
  state: WorktreeState,
  options: GitSummaryOptions,
): string | undefined {
  const files = [...state.files].sort((left, right) => left.path.localeCompare(right.path));
  if (files.length === 0) return undefined;

  const limit = Math.max(1, Math.floor(options.maxFiles));
  const isFile = options.isFile ?? isRegularFile;
  if (options.page !== undefined) {
    const shown = pageSlice(files, options.page, options.pageSize ?? limit);
    const paged: string[] = [options.header ?? `📝 ${files.length} 个文件有改动`];
    for (const file of shown.shown) {
      paged.push(renderLine(state.root, file, isFile, options.session));
    }
    const nav = options.pageCommand === undefined
      ? []
      : pageLinks(shown.page, shown.pages, options.pageCommand);
    if (nav.length > 0) paged.push('', actionRow(...nav));
    return paged.join('\n');
  }
  const lines = [options.header ?? `📝 ${files.length} 个文件有改动`];
  for (const file of files.slice(0, limit)) {
    lines.push(renderLine(state.root, file, isFile, options.session));
  }
  const hidden = files.length - Math.min(limit, files.length);
  if (hidden > 0) lines.push(`· …另有 ${hidden} 个`);
  return lines.join('\n');
}
