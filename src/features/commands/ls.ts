/**
 * 目录条目都是可点击命令：目录填 `/ls <路径>`、文件填 `/get <路径>`。
 * 不给 `.` / `..`：QQ 里它们渲染成的按钮太小，点起来费劲。
 * 未指定会话时用绝对路径，点进任何一层都稳；指定会话时沿用 `#<会话>` 加相对路径，
 * 点开仍落在同一会话的工作目录。
 */
import type { CommandDeps, SlashCommand } from './types.ts';
import { parseRest } from './args.ts';
import { commandLinkRaw } from '../format/inline.ts';
import { sessionRelativePath } from '../file-links.ts';
import { shortSessionId } from '../session/session-id.ts';
import { resolveSessionDirectory, takeSessionPrefix } from './session-cwd.ts';
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

/** 一次最多列多少条：够逛，又不至于刷屏 */
const MAX_ENTRIES = 40;

const USAGE = [
  '### 📖 /ls 用法',
  '',
  '`/ls [路径]` 列出子目录',
  '`/ls #<会话> [路径]` 列出该会话工作目录里的子目录',
  '',
  '不写路径看当前目录（dsh 进程启动时所在的位置）或指定会话的工作目录；路径可用绝对路径或 `~`',
].join('\n');

type Listing =
  | { ok: true; dirs: string[]; files: string[] }
  | { ok: false; reason: 'missing' | 'not-directory' | 'denied' };

interface ListingScope {
  readonly session: string;
  readonly base: string;
}

export function lsCommand({ shell, manager, logger }: CommandDeps): SlashCommand {
  return {
    name: 'ls',
    group: '文件与执行',
    description: '列出目录内容',
    usage: USAGE,
    handler: async (cmdCtx) => {
      const raw = parseRest(cmdCtx.raw ?? '');
      const prefix = takeSessionPrefix(raw);
      let arg = raw;
      let base = shell.root();
      let scope: ListingScope | undefined;
      if (prefix !== undefined) {
        const resolved = await resolveSessionDirectory(manager, prefix.target, logger, 'ls');
        if (!resolved.ok) return resolved.text;
        base = resolved.directory;
        arg = parseRest(prefix.rest);
        scope = { session: `#${shortSessionId(resolved.sessionId)}`, base };
      }
      const text = renderListing(arg, base, scope);

      return text;
    },
  };
}

export function resolveLsTarget(base: string, arg: string): string {
  if (arg === '') return resolve(base);
  if (arg === '~') return homedir();
  if (arg.startsWith('~/') || arg.startsWith('~\\')) return resolve(homedir(), arg.slice(2));
  return isAbsolute(arg) ? resolve(arg) : resolve(base, arg);
}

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

/** 坏链接当作不是目录，别让一个坏链接拖垮整个列表 */
function isDirectoryLink(parent: string, name: string): boolean {
  try {
    return statSync(join(parent, name)).isDirectory();
  } catch {
    return false;
  }
}

function entryCommand(kind: 'ls' | 'get', path: string, scope: ListingScope | undefined): string {
  if (scope === undefined) return `/${kind} ${path}`;
  const rel = sessionRelativePath(path, scope.base);
  return `/${kind} ${scope.session} ${rel ?? path}`;
}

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
  const entries = [
    ...listing.dirs.map((name) => ({ name, dir: true })),
    ...listing.files.map((name) => ({ name, dir: false })),
  ];
  const shown = entries.slice(0, MAX_ENTRIES);
  for (const entry of shown) {
    const path = join(target, entry.name);
    // 文件名不过净化，否则 `_` `~` 会被删掉，按钮上的名字和真实文件对不上
    lines.push(commandLinkRaw(entryCommand(entry.dir ? 'ls' : 'get', path, scope), entry.name));
  }
  if (entries.length === 0) lines.push('（这里是空的）');

  if (entries.length > shown.length) {
    lines.push('', `还有 ${entries.length - shown.length} 个条目，用 \`/ls <路径>\` 看更多`);
  }
  return lines.join('\n');
}
