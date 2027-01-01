/** 末尾留一个空格，用户可以直接接着写正文 */
export function sessionReferenceToken(sessionId) {
    return `@${sessionId} `;
}
export async function translateSessionReferences(text, references, sessionId) {
    if (references === undefined)
        return text;
    return references.resolve(sessionId, text);
}
//# sourceMappingURL=session-reference.js.map