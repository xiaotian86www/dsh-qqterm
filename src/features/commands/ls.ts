/**
 * 目录浏览命令：/ls
 *
 *   /ls              列出当前目录的子目录
 *   /ls <路径>       列出指定目录（相对当前目录 / 绝对路径 / `~` 开头都认）
 *
 * 与 `/run`、`/get` 同一组扩展功能：在 QQ 里远程逛这台电脑。默认根目录是宿主
 * 进程的当前目录；开头写 `#<会话>` 时改用该会话此刻的工作目录。
 *
 * 用途是「在 QQ 里逛目录」：点目录进去继续看，点文件直接把它发到聊天里（`/get`）。
 * 所以每个条目都是一个可点击命令：目录填 `/ls <路径>`、文件填 `/get <路径>`。
 *
 * 不给 `.` / `..` 这类固定条目——在 QQ 里它们渲染成的按钮太小，点起来费劲，
 * 回上一级直接写路径更实在。
 *
 * 未指定会话时条目的命令文本用**绝对路径**：点进任何一层都稳；指定会话时条目
 * 沿用 `#<会话>` 加相对路径，点开仍落在同一会话的工作目录。
 *
 * 与 `/run` 同一权限面：列目录等于让人看见这台电脑的文件系统，只允许唯一绑定用户
 * （`access.owner`）。
 */
import type { CommandDeps, SlashCommand } from './types.ts';
import { parseRest } from './args.ts';
import { commandLinkRaw } from '../format/inline.ts';
import { shortSessionId } from '../session/session-id.ts';
import { resolveSessionDirectory, takeSessionPrefix } from './session-cwd.ts';
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';

/** 一次最多列多少个子目录（够逛，又不至于刷屏） */
const MAX_ENTRIES = 40;

const USAGE = [
  '### 📖 /ls 用法',
  '',
  '`/ls [路径]` 列出子目录',
  '`/ls #<会话> [路径]` 列出该会话工作目录里的子目录',
  '',
  '不写路径看当前目录（dsh 进程启动时所在的位置）或指定会话的工作目录；路径可用绝对路径或 `~`',
].join('\n');

/** 列目录的结果 */
type Listing =
  | { ok: true; dirs: string[]; files: string[] }
  | { ok: false; reason: 'missing' | 'not-directory' | 'denied' };

/** 指定会话时条目的命令沿用该会话与相对路径 */
interface ListingScope {
  readonly session: string;
  readonly base: string;
}

/** /ls — 列出目录里的子目录 */
export function lsCommand({ sendText, shell, manager, logger }: CommandDeps): SlashCommand {
  return {
    name: 'ls',
    group: '文件与执行',
    // 列目录 = 暴露文件系统结构：与 /run、/get 同一权限面
    description: '列出目录内容',
    usage: USAGE,
    handler: async (cmdCtx) => {
      // 整行都是路径：带空格的路径不用引号也对，写了引号就去掉
      const raw = parseRest(cmdCtx.raw ?? '');
      const prefix = takeSessionPrefix(raw);
      let arg = raw;
      let base = shell.root();
      let scope: ListingScope | undefined;
      if (prefix !== undefined) {
        const resolved = await resolveSessionDirectory(manager, prefix.target, logger, 'ls');
        if (!resolved.ok) {
          sendText(resolved.text);
          return;
        }
        base = resolved.directory;
        arg = parseRest(prefix.rest);
        scope = { session: `#${shortSessionId(resolved.sessionId)}`, base };
      }
      const text = renderListing(arg, base, scope);

      // 统一走 markdown 通道：否则 `###` 与 <qqbot-cmd-input> 会成为字面文本
      sendText(text);
      return;
    },
  };
}

/**
 * 把参数解析成绝对路径。
 *
 * - 空 → 根目录（宿主进程当前目录）；
 * - `~` / `~/xxx` → home 目录（手机上比敲绝对路径省事）；
 * - 绝对路径 → 原样规范化；
 * - 其它 → 相对根目录解析。
 *
 * @param base 根目录（`execRoot`）
 * @param arg 用户输入（已 trim）
 */
export function resolveLsTarget(base: string, arg: string): string {
  if (arg === '') return resolve(base);
  if (arg === '~') return homedir();
  if (arg.startsWith('~/') || arg.startsWith('~\\')) return resolve(homedir(), arg.slice(2));
  return isAbsolute(arg) ? resolve(arg) : resolve(base, arg);
}

/** 列出一个目录里的子目录与文件（符号链接按指向的类型归类） */
function listEntries(target: string): Listing {
  let stats;
  try {
    stats = statSync(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === 'EACCES' || code === 'EPERM' ? 'denied' : 'missing' };
  }
  if (!stats.isDirectory()) return { ok: false, reason: 'not-directory' };

  try {
    const dirs: string[] = [];
    const files: string[] = [];
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      const isDir = entry.isDirectory()
        || (entry.isSymbolicLink() && isDirectoryLink(target, entry.name));
      (isDir ? dirs : files).push(entry.name);
    }
    const byName = (left: string, right: string) => left.localeCompare(right);
    return { ok: true, dirs: dirs.sort(byName), files: files.sort(byName) };
  } catch {
    return { ok: false, reason: 'denied' };
  }
}

/** 符号链接是否指向目录（读不到就当作不是，别让一个坏链接拖垮整个列表） */
function isDirectoryLink(parent: string, name: string): boolean {
  try {
    return statSync(join(parent, name)).isDirectory();
  } catch {
    return false;
  }
}

/** 条目点开后的命令：指定会话时用 `#<会话>` 加相对路径，路径无法安全拼回命令时退回绝对路径 */
function entryCommand(kind: 'ls' | 'get', path: string, scope: ListingScope | undefined): string {
  if (scope === undefined) return `/${kind} ${path}`;
  const rel = relative(scope.base, path);
  const unsafe = rel === ''
    || isAbsolute(rel)
    || /[\r\n]/.test(rel)
    || /^\s|\s$/.test(rel)
    || /^["']/.test(rel)
    || rel === '~'
    || rel.startsWith('~/') || rel.startsWith('~\\');
  return unsafe ? `/${kind} ${path}` : `/${kind} ${scope.session} ${rel}`;
}

/** 渲染 `/ls` 的输出 */
function renderListing(arg: string, base: string, scope?: ListingScope): string {
  const target = resolveLsTarget(base, arg);
  const listing = listEntries(target);
  if (!listing.ok) {
    switch (listing.reason) {
      case 'not-directory':
        return `⚠️ 不是目录: \`${target}\``;
      case 'denied':
        return `⚠️ 没有权限读取: \`${target}\``;
      default:
        return `⚠️ 目录不存在: \`${target}\``;
    }
  }

  const lines = [`### 📁 ${basename(target) || target} · \`${target}\``, ''];
  // 目录在前、文件在后，合计不超过上限
  const entries = [
    ...listing.dirs.map((name) => ({ name, dir: true })),
    ...listing.files.map((name) => ({ name, dir: false })),
  ];
  const shown = entries.slice(0, MAX_ENTRIES);
  for (const entry of shown) {
    const path = join(target, entry.name);
    // 目录点一下填 `/ls <路径>`，文件点一下填 `/get <路径>` 直接发文件；指定会话时
    // 沿用 `#<会话>` 与相对路径，点开仍是该会话的工作目录；
    // 文件名不过净化，否则 `_` `~` 会被删掉，按钮上的名字和真实文件对不上
    lines.push(commandLinkRaw(entryCommand(entry.dir ? 'ls' : 'get', path, scope), entry.name));
  }
  if (entries.length === 0) lines.push('（这里是空的）');

  if (entries.length > shown.length) {
    lines.push('', `还有 ${entries.length - shown.length} 个条目，用 \`/ls <路径>\` 看更多`);
  }
  return lines.join('\n');
}
