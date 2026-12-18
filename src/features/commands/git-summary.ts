/**
 * 改动清单 —— 当前工作区有哪些改动，每个文件给 `/diff`，能发的再给 `/get`。
 *
 * 只做渲染：读取、解析与 git 执行在 git-status.ts。
 * 清单是工作区「此刻」的全部改动，不是某轮增量。
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { commandLinkRaw } from '../format/inline.ts';
import { diffCommandFor, getCommandFor } from '../file-links.ts';
import { changeKind, type ChangeKind, type ChangedFile, type WorktreeState } from './git-status.ts';

/** 回执链接的会话作用域：用该会话此刻的工作目录把绝对路径变成相对路径 */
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
  /** 当前会话或 `/diff #<会话>` 的会话；给了才把路径与完整文件链接带上会话 */
  session?: GitSummarySession;
}

/** 可发送的普通文件：读不到、是目录都算不能发 */
function isRegularFile(absolute: string): boolean {
  try {
    return statSync(absolute).isFile();
  } catch {
    return false;
  }
}

/** 行首标明变化类型的单字母，与 git 的 A/M/D/R 同一套 */
const CHANGE_LETTER: Record<ChangeKind, string> = {
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  modified: 'M',
};

/** 一条改动：展示用路径、目标文件的绝对路径、变化类型；重命名再带原路径 */
export interface ChangeLine {
  path: string;
  absolute: string;
  kind: ChangeKind;
  from?: string;
}

/**
 * 一行改动：行首单字母标明变化类型，路径链到 `/diff`，存在且是普通文件时再加
 * `/get`。单文件回执与改动清单共用这一行，两处不各写一套。
 */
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

/**
 * 渲染清单；没有改动返回 undefined（调用方据此不发消息）。
 *
 * 路径按仓库相对展示；没有会话作用域时点链接填绝对路径，有会话时按该会话目录
 * 给相对路径，无法安全相对化时仍带会话并用绝对路径。
 */
export function renderGitSummary(
  state: WorktreeState,
  options: GitSummaryOptions,
): string | undefined {
  const files = [...state.files].sort((left, right) => left.path.localeCompare(right.path));
  if (files.length === 0) return undefined;

  const limit = Math.max(1, Math.floor(options.maxFiles));
  const isFile = options.isFile ?? isRegularFile;
  const lines = [options.header ?? `📝 ${files.length} 个文件有改动`];
  for (const file of files.slice(0, limit)) {
    lines.push(renderLine(state.root, file, isFile, options.session));
  }
  const hidden = files.length - Math.min(limit, files.length);
  if (hidden > 0) lines.push(`· …另有 ${hidden} 个`);
  return lines.join('\n');
}
