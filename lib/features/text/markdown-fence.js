/**
 * 围栏代码块收尾：只处理 Markdown 围栏标记。
 */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
function fenceMark(line) {
    const match = line.match(FENCE_OPEN);
    if (!match)
        return null;
    const mark = match[1];
    if (mark[0] === '`' && match[2].includes('`'))
        return null;
    return mark;
}
function isFenceClose(line, mark) {
    const match = line.match(FENCE_CLOSE);
    return match !== null && match[1][0] === mark[0] && match[1].length >= mark.length;
}
export function closeOpenFence(text) {
    const lines = text.split('\n');
    let open = null;
    for (const line of lines) {
        if (open === null) {
            open = fenceMark(line);
            continue;
        }
        if (isFenceClose(line, open))
            open = null;
    }
    if (open === null)
        return text;
    return `${text}${text.endsWith('\n') ? '' : '\n'}${open}`;
}
//# sourceMappingURL=markdown-fence.js.map