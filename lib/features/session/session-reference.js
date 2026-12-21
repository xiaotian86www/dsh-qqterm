/**
 * `@session:#<短id>` 的语法解析与宿主 mention 换算只在这里做，宿主只返回候选。
 * 正则的负向断言不让 `@` 紧跟字母、数字或 `@`，避免把 `a@session:#x` 这类邮箱误认成引用。
 */
import { shortSessionId } from "./session-id.js";
const SESSION_REFERENCE = /(?<![\w@])@session:#([\w-]{4,64})/g;
/** 末尾留一个空格，用户可以直接接着写正文 */
export function sessionReferenceToken(sessionId) {
    return `@session:#${shortSessionId(sessionId)} `;
}
export function collectSessionRefIds(text) {
    if (!text.includes('@session:#'))
        return [];
    const ids = [];
    for (const match of text.matchAll(SESSION_REFERENCE)) {
        const id = match[1];
        if (id !== undefined && !ids.includes(id))
            ids.push(id);
    }
    return ids;
}
export function applySessionMentions(text, mentions) {
    if (mentions.size === 0)
        return text;
    return text.replace(SESSION_REFERENCE, (whole, id) => mentions.get(id) ?? whole);
}
function mentionMapFor(candidates, refIds) {
    const wanted = new Set(refIds);
    const map = new Map();
    for (const candidate of candidates) {
        if (typeof candidate.mention !== 'string' || candidate.mention === '')
            continue;
        const short = shortSessionId(candidate.sessionId);
        if (!wanted.has(candidate.sessionId) && !wanted.has(short))
            continue;
        map.set(candidate.sessionId, candidate.mention);
        map.set(short, candidate.mention);
    }
    return map;
}
export async function translateSessionReferences(text, references, sessionId) {
    if (references === undefined)
        return text;
    const refIds = collectSessionRefIds(text);
    if (refIds.length === 0)
        return text;
    const candidates = await references.candidates(sessionId);
    return applySessionMentions(text, mentionMapFor(candidates, refIds));
}
//# sourceMappingURL=session-reference.js.map