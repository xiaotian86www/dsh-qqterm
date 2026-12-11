/**
 * 改动清单 —— 当前工作区有哪些改动，每个文件给 `/diff`，能发的再给 `/get`。
 *
 * 只做渲染：读取与解析在 shell/git-status.ts，git 只读执行在 shell/git.ts。
 * 清单是工作区「此刻」的全部改动，不是某轮增量。
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { commandLinkRaw } from '../shared/inline.ts';
import { changeKind, type ChangeKind, type ChangedFile, type WorktreeState } from '../shell/git-status.ts';

export interface GitSummaryOptions {
  /** 最多列多少个文件（小于 1 按 1 处理） */
  maxFiles: number;
  /** 首行标题；缺省是「📝 N 个文件有改动」 */
  header?: string;
  /** 该绝对路径是不是可发送的普通文件；默认查文件系统 */
  isFile?(absolute: string): boolean;
}

/** 可发送的普通文件：读不到、是目录都算不能发 */
function isRegularFile(absolute: string): boolean {
  try {
    return statSync(absolute).isFile();
  } catch {
    return false;
  }
}

/** 变化类型在清单里的写法；与单文件 diff 标题同一套词 */
const CHANGE_LABEL: Record<ChangeKind, string> = {
  added: '新增',
  deleted: '已删除',
  renamed: '重命名',
  modified: '修改',
};

/** 一行：路径带变化类型并指向 `/diff`，存在且是普通文件时再加一个 `/get` 链接 */
function renderLine(root: string, file: ChangedFile, isFile: (absolute: string) => boolean): string {
  const absolute = join(root, file.path);
  const kind = changeKind(file);
  const label = kind === 'renamed' && file.from !== undefined
    ? `${file.path}（原 ${file.from}）`
    : `${file.path}（${CHANGE_LABEL[kind]}）`;
  const parts = [commandLinkRaw(`/diff ${absolute}`, label)];
  if (kind !== 'deleted' && isFile(absolute)) {
    parts.push(commandLinkRaw(`/get ${absolute}`, '完整文件'));
  }
  return `· ${parts.join('  ')}`;
}

/**
 * 渲染清单；没有改动返回 undefined（调用方据此不发消息）。
 *
 * 路径按仓库相对展示，点链接填的是绝对路径——与 `/ls` 的条目同一约定，点进
 * 任何一层都稳。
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
    lines.push(renderLine(state.root, file, isFile));
  }
  const hidden = files.length - Math.min(limit, files.length);
  if (hidden > 0) lines.push(`· …另有 ${hidden} 个`);
  return lines.join('\n');
}
