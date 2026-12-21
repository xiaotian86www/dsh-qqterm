import { commandLink } from "../format/inline.js";
export const COMMAND_PREFIXES = ['/', '／'];
const TRAILING_PUNCT_RE = /[?!.,;:。，、；：！？…]+$/;
/** 只要开头是命令前缀就返回候选，即使后面不是合法指令名（如 `/usr/local/bin`、`/今天`）也按未知指令回执。 */
export function parseCommandCandidate(content) {
    const text = content.replace(/<@!?[^>]+>\s*/g, '').trim();
    const prefix = COMMAND_PREFIXES.find((p) => text.startsWith(p));
    if (prefix === undefined)
        return undefined;
    const rest = text.slice(prefix.length);
    const token = /^\s*\S+/.exec(rest)?.[0] ?? rest;
    const name = token.trim().toLowerCase().replace(TRAILING_PUNCT_RE, '');
    return { raw: token, name, prefix };
}
/** 阈值随名字长度收紧：短名字只容 1 个编辑，避免把毫不相干的词硬凑成建议。 */
export function suggestCommand(name, candidates) {
    const target = name.toLowerCase();
    let best;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
        const distance = levenshtein(target, candidate.toLowerCase());
        if (distance < bestDistance) {
            best = candidate;
            bestDistance = distance;
        }
    }
    if (best === undefined)
        return undefined;
    const threshold = target.length <= 4 ? 1 : 2;
    return bestDistance <= threshold ? best : undefined;
}
export function buildUnknownCommandReply(candidate, suggestion, options = {}) {
    const context = options.context ?? 'message';
    const typed = `${candidate.prefix}${candidate.raw}`;
    const lines = [`⚠️ 没有 \`${typed}\` 这个指令${candidate.prefix === '/' ? '' : '（前缀要半角 `/`）'}。`];
    if (suggestion !== undefined) {
        lines.push(`你想用的是不是 ${commandLink(`/${suggestion}`, `/${suggestion}`)}？`);
    }
    else if (context === 'help') {
        lines.push('全部指令见 `/help`。');
    }
    else {
        lines.push('如果只是普通文本，去掉开头的 `/` 再发；全部指令见 `/help`。');
    }
    return lines.join('\n');
}
export function collectCommandNames(commands) {
    const names = [];
    for (const command of commands) {
        const list = Array.isArray(command.name) ? command.name : [command.name];
        for (const name of list)
            names.push(name);
    }
    return names;
}
function levenshtein(a, b) {
    if (a === b)
        return 0;
    if (a.length === 0)
        return b.length;
    if (b.length === 0)
        return a.length;
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i += 1) {
        const current = [i];
        for (let j = 1; j <= b.length; j += 1) {
            const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
            const deletion = (previous[j] ?? 0) + 1;
            const insertion = (current[j - 1] ?? 0) + 1;
            current[j] = Math.min(substitution, deletion, insertion);
        }
        previous = current;
    }
    return previous[b.length] ?? 0;
}
//# sourceMappingURL=unknown-command.js.map