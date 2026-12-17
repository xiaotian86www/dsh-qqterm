/**
 * 会话引用的通用表达：`@session:#<短id>`。
 *
 * 语法、渲染、解析、替换都在这里，是唯一出处：功能层用它渲染链接，宿主层用它
 * 把引用翻译成宿主认的 mention；会话层只把正文交给宿主，不碰引用。
 *
 * `@` 前面不能紧跟字母、数字或 `@`，邮箱那样的 `a@session:#x` 因此不会被误认；
 * `session` 是命名空间，以后加别的引用种类不必改语法。
 */
import { shortSessionId } from './session-id.ts';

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
