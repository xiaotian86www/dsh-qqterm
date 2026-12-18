/**
 * 会话引用的通用表达：`@session:#<短id>`。
 *
 * 语法、渲染、解析、替换都在这里，是唯一出处：功能层用它渲染链接，也用它把
 * 引用换成宿主给的 mention；宿主只返回候选，不解析引用语法。
 *
 * `@` 前面不能紧跟字母、数字或 `@`，邮箱那样的 `a@session:#x` 因此不会被误认；
 * `session` 是命名空间，以后加别的引用种类不必改语法。
 */
import { shortSessionId } from './session-id.ts';
import type { SessionMentionCandidate, SessionReferencesLike } from '../host-port.ts';

const SESSION_REFERENCE = /(?<![\w@])@session:#([\w-]{4,64})/g;

/** 渲染成可直接填进输入框的引用（末尾留一个空格，接着写正文） */
export function sessionReferenceToken(sessionId: string): string {
  return `@session:#${shortSessionId(sessionId)} `;
}

/** 文本里出现过的会话引用（去重、按出现顺序）；空数组表示不必再问宿主 */
export function collectSessionRefIds(text: string): string[] {
  if (!text.includes('@session:#')) return [];
  const ids: string[] = [];
  for (const match of text.matchAll(SESSION_REFERENCE)) {
    const id = match[1];
    if (id !== undefined && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** 能解析的引用换成 mention，解析不到的保持原样（引用块里的同样处理） */
export function applySessionMentions(
  text: string,
  mentions: ReadonlyMap<string, string>,
): string {
  if (mentions.size === 0) return text;
  return text.replace(SESSION_REFERENCE, (whole: string, id: string) => mentions.get(id) ?? whole);
}

/** 候选表按这次要引用的 id 收窄；短 id 与完整 id 都进表 */
function mentionMapFor(
  candidates: readonly SessionMentionCandidate[],
  refIds: readonly string[],
): Map<string, string> {
  const wanted = new Set(refIds);
  const map = new Map<string, string>();
  for (const candidate of candidates) {
    if (typeof candidate.mention !== 'string' || candidate.mention === '') continue;
    const short = shortSessionId(candidate.sessionId);
    if (!wanted.has(candidate.sessionId) && !wanted.has(short)) continue;
    map.set(candidate.sessionId, candidate.mention);
    map.set(short, candidate.mention);
  }
  return map;
}

/** 把正文里的 @session:#短id 换成宿主 mention；宿主没有这个能力就保留原文 */
export async function translateSessionReferences(
  text: string,
  references: SessionReferencesLike | undefined,
  sessionId: string,
): Promise<string> {
  if (references === undefined) return text;
  const refIds = collectSessionRefIds(text);
  if (refIds.length === 0) return text;
  const candidates = await references.candidates(sessionId);
  return applySessionMentions(text, mentionMapFor(candidates, refIds));
}
