/**
 * 未知指令的解析、建议与回执文案
 *
 * 只要消息以命令前缀开头且没匹配到已注册命令，就是未知指令；这里负责提取候选、
 * 建议与回执文案。分发顺序在 commands/dispatch.ts。
 */
import { commandLink } from "../shared/inline.js";
/** 指令前缀：半角 `/` 与中文输入法下很容易打出的全角 `／` */
export const COMMAND_PREFIXES = ['/', '／'];
/** 名字尾部的标点（`/model?`、`/status。` 这类手滑） */
const TRAILING_PUNCT_RE = /[?!.,;:。，、；：！？…]+$/;
/**
 * 把消息内容解析成指令候选；只有不以命令前缀开头时返回 undefined
 *
 * 只要开头是前缀，即使后面不是合法的 ASCII 指令名，也按未知指令回执：
 * - `/help`、`/model?` → 指令
 * - `/`、`/ model`、`/usr/local/bin`、`/今天` → 未知指令候选
 */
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
/**
 * 在已注册指令里找最接近的一个（编辑距离）
 *
 * 阈值随名字长度收紧：`/stp` 这种 3 字母只容 1 个编辑，
 * `/sesions` 这种长名字容 2 个，避免把毫不相干的词硬凑成建议。
 */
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
/** 拼装拒绝文案（带建议时给可点击指令按钮） */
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
/** 展平命令列表里的名字与别名（不含前缀） */
export function collectCommandNames(commands) {
    const names = [];
    for (const command of commands) {
        const list = Array.isArray(command.name) ? command.name : [command.name];
        for (const name of list)
            names.push(name);
    }
    return names;
}
/** 编辑距离（滚动两行，长名字也只占 O(n) 内存） */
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