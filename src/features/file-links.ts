/** 本地文件链接 → /get 命令；只改写真实存在的普通文件，代码块与行内代码不动。 */
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { cleanInline, clip, commandLink } from './format/inline.ts';
import { shortSessionId } from './session/session-id.ts';

const LOCAL_PATH = /^(?:[\/\\]|\.{1,2}[\/\\]|[a-z]:[\/\\])/i;

/** Markdown 尖括号目标里的 Windows 盘符路径可能带多余前导分隔符，如 `</D:/...>`。 */
const SLASHED_WINDOWS_DRIVE = /^[\/\\]+(?=[a-z]:[\/\\])/i;

const LINK = /\[([^\]\n]*)\]\(\s*(<[^>\n]*>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;

const INLINE_CODE = /`[^`\n]*`/g;

const SHOW_MAX = 28;


export function resolveLocalFile(rawTarget: string, cwd: string | undefined): string | undefined {
  const target = rawTarget.trim();
  if (target === '' || target.includes('?')) return undefined;

  const hash = target.indexOf('#');
  if (hash !== -1 && /^L\d/i.test(target.slice(hash + 1))) return undefined;
  const path = (hash === -1 ? target : target.slice(0, hash)).trim();
  if (path === '') return undefined;

  // Windows 会把盘符前多出的分隔符当成当前盘根目录下的同名目录，去掉尖括号后便找不到文件。
  const local = process.platform === 'win32' ? path.replace(SLASHED_WINDOWS_DRIVE, '') : path;

  if (!LOCAL_PATH.test(local)) {
    if (cwd === undefined || /^[a-z][a-z0-9+.-]*:/i.test(local) || local.startsWith('//')) return undefined;
  }

  let absolute: string;
  if (local === '~') absolute = homedir();
  else if (local.startsWith('~/') || local.startsWith('~\\')) absolute = resolve(homedir(), local.slice(2));
  else if (isAbsolute(local)) absolute = local;
  else if (cwd !== undefined) absolute = resolve(cwd, local);
  else return undefined;

  try {
    if (!statSync(absolute).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return absolute;
}

/** 相对会话目录的路径；在会话目录外（含跨盘）返回 undefined */
function relativeInsideSession(absolute: string, cwd: string): string | undefined {
  const rel = relative(cwd, absolute);
  if (isAbsolute(rel) || rel.split(/[\\/]/, 1)[0] === '..') return undefined;
  return rel;
}

function safeRelative(rel: string): string | undefined {
  const unsafe = rel === ''
    || rel === '.'
    || /[\r\n]|^\s|\s$/.test(rel)
    || /^["']/.test(rel)
    || rel === '~'
    || rel.startsWith('~/') || rel.startsWith('~\\');
  return unsafe ? undefined : rel;
}

/** 路径位于会话目录内且能安全拼回命令时给相对路径；目录外或无法安全相对化返回 undefined */
export function sessionRelativePath(absolute: string, cwd: string): string | undefined {
  const rel = relativeInsideSession(absolute, cwd);
  return rel === undefined ? undefined : safeRelative(rel);
}

/** 路径能用安全相对路径表达时才带会话短 id；目录外或无法安全相对化时用不带会话的绝对路径。 */
export function sessionPathCommand(
  kind: 'get' | 'ls' | 'diff',
  absolute: string,
  cwd: string | undefined,
  sessionId: string | undefined,
): string {
  const plain = `/${kind} ${absolute}`;
  if (sessionId === undefined || cwd === undefined) return plain;
  const short = shortSessionId(sessionId);
  if (short.length < 4) return plain;
  const rel = sessionRelativePath(absolute, cwd);
  if (rel === undefined) return plain;
  return `/${kind} #${short} ${rel}`;
}

/** `/get` 命令：指定会话、目录已知且路径能安全相对化时带会话；否则用不带会话的绝对路径。 */
export function getCommandFor(absolute: string, cwd: string | undefined, sessionId: string | undefined): string {
  return sessionPathCommand('get', absolute, cwd, sessionId);
}

/** `/diff` 命令：同 getCommandFor 的会话与路径选择，优先按该会话的工作目录相对化。 */
export function diffCommandFor(absolute: string, cwd: string | undefined, sessionId: string | undefined): string {
  return sessionPathCommand('diff', absolute, cwd, sessionId);
}

function rewriteText(part: string, cwd: string | undefined, sessionId: string | undefined): string {
  return part.replace(LINK, (whole, label: string, rawTarget: string, offset: number) => {
    if (part[offset - 1] === '!') return whole;
    const target = rawTarget.startsWith('<') ? rawTarget.slice(1, -1) : rawTarget;
    const absolute = resolveLocalFile(target, cwd);
    if (absolute === undefined) return whole;

    const show = clip(cleanInline(label), SHOW_MAX) || basename(absolute);
    return commandLink(getCommandFor(absolute, cwd, sessionId), show);
  });
}

function rewriteLine(line: string, cwd: string | undefined, sessionId: string | undefined): string {
  let out = '';
  let last = 0;
  for (const match of line.matchAll(INLINE_CODE)) {
    const start = match.index ?? 0;
    out += rewriteText(line.slice(last, start), cwd, sessionId);
    out += match[0];
    last = start + match[0].length;
  }
  return out + rewriteText(line.slice(last), cwd, sessionId);
}


export function rewriteLocalFileLinks(
  text: string,
  cwd: string | undefined,
  sessionId?: string,
): string {
  if (!text.includes('](')) return text;

  const lines = text.split('\n');
  let fenced = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) lines[i] = rewriteLine(line, cwd, sessionId);
  }
  return lines.join('\n');
}

/** 按会话改写链接；会话未获取时原样返回，已获取但目录未知时仍改写绝对路径链接。 */
export function createSessionLinkRewriter<T>(
  sessions: {
    findBySessionId(sessionId: string): { agent: T } | undefined;
    directoryForAgent(agent: T): string | undefined;
  },
): (sessionId: string | undefined, text: string) => string {
  return (sessionId, text) => {
    if (sessionId === undefined || !text.includes('](')) return text;
    const record = sessions.findBySessionId(sessionId);
    if (record === undefined) return text;
    return rewriteLocalFileLinks(text, sessions.directoryForAgent(record.agent), sessionId);
  };
}
