/** 本地文件链接 → /get 命令；只改写真实存在的普通文件，代码块与行内代码不动。 */
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';
import { cleanInline, clip, commandLink } from "../shared/inline.js";
const LOCAL_PATH = /^(?:[\/\\]|\.{1,2}[\/\\]|[a-z]:[\/\\])/i;
const LINK = /\[([^\]\n]*)\]\(\s*(<[^>\n]*>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
const INLINE_CODE = /`[^`\n]*`/g;
const SHOW_MAX = 28;
export function resolveLocalFile(rawTarget, cwd) {
    const target = rawTarget.trim();
    if (target === '' || target.includes('?'))
        return undefined;
    const hash = target.indexOf('#');
    if (hash !== -1 && /^L\d/i.test(target.slice(hash + 1)))
        return undefined;
    const path = (hash === -1 ? target : target.slice(0, hash)).trim();
    if (path === '')
        return undefined;
    if (!LOCAL_PATH.test(path)) {
        if (cwd === undefined || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//'))
            return undefined;
    }
    let absolute;
    if (path === '~')
        absolute = homedir();
    else if (path.startsWith('~/') || path.startsWith('~\\'))
        absolute = resolve(homedir(), path.slice(2));
    else if (isAbsolute(path))
        absolute = path;
    else if (cwd !== undefined)
        absolute = resolve(cwd, path);
    else
        return undefined;
    try {
        if (!statSync(absolute).isFile())
            return undefined;
    }
    catch {
        return undefined;
    }
    return absolute;
}
function rewriteText(part, cwd) {
    return part.replace(LINK, (whole, label, rawTarget, offset) => {
        if (part[offset - 1] === '!')
            return whole;
        const target = rawTarget.startsWith('<') ? rawTarget.slice(1, -1) : rawTarget;
        const absolute = resolveLocalFile(target, cwd);
        if (absolute === undefined)
            return whole;
        const show = clip(cleanInline(label), SHOW_MAX) || basename(absolute);
        return commandLink(`/get ${absolute}`, show);
    });
}
function rewriteLine(line, cwd) {
    let out = '';
    let last = 0;
    for (const match of line.matchAll(INLINE_CODE)) {
        const start = match.index ?? 0;
        out += rewriteText(line.slice(last, start), cwd);
        out += match[0];
        last = start + match[0].length;
    }
    return out + rewriteText(line.slice(last), cwd);
}
export function rewriteLocalFileLinks(text, cwd) {
    if (!text.includes(']('))
        return text;
    const lines = text.split('\n');
    let fenced = false;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        if (/^\s*(```|~~~)/.test(line)) {
            fenced = !fenced;
            continue;
        }
        if (!fenced)
            lines[i] = rewriteLine(line, cwd);
    }
    return lines.join('\n');
}
//# sourceMappingURL=file-links.js.map