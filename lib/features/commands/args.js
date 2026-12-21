import { commandLink } from "../format/inline.js";
export const QUOTE_OPEN_TEXT = '⚠️ 引号没有闭合';
/** 回执末尾统一的用法入口：做成可点击指令，命令不各自拼纯文本 */
export function usageHint(command) {
    return ` · 用法: ${commandLink(`/help ${command}`, `/help ${command}`)}`;
}
export function tokenize(raw) {
    const tokens = [];
    let current = '';
    let quote;
    let quoted = false;
    let started = false;
    let offset = 0;
    for (let index = 0; index < raw.length; index += 1) {
        const ch = raw[index];
        if (quote !== undefined) {
            if (ch === quote)
                quote = undefined;
            else
                current += ch;
            continue;
        }
        if (ch === '"' || ch === "'") {
            if (!started) {
                quoted = true;
                offset = index;
            }
            quote = ch;
            started = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (started) {
                tokens.push({ value: current, quoted, offset });
                current = '';
                quoted = false;
                started = false;
            }
            continue;
        }
        if (!started)
            offset = index;
        current += ch;
        started = true;
    }
    if (quote !== undefined)
        return { tokens, error: 'quote-open' };
    if (started)
        tokens.push({ value: current, quoted, offset });
    return { tokens };
}
export function looksLikeParam(token) {
    return !token.quoted && token.value.startsWith('-') && token.value !== '-';
}
/** 整段被一对引号完整包住才去掉这对引号：`"a" "b"` 是两个值，不能只去首尾 */
export function parseRest(raw) {
    const text = raw.trim();
    const quote = text[0];
    if (text.length < 2 || (quote !== '"' && quote !== "'"))
        return text;
    const close = text.indexOf(quote, 1);
    if (close !== text.length - 1)
        return text;
    return text.slice(1, -1);
}
/** 可点击命令的 text 必须真能执行：值里同时有 `"` 与 `'` 时无法转义，返回 undefined，调用方降级成纯文本 */
export function quoteArg(value) {
    if (!/[\s"']/.test(value))
        return value;
    if (!value.includes('"'))
        return `"${value}"`;
    if (!value.includes("'"))
        return `'${value}'`;
    return undefined;
}
/** 用户把参数写错：message 可直接回给用户，命令不再执行 */
export class ArgError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ArgError';
    }
}
export function optionValue(args, name) {
    return args.options[name];
}
/** 合写的短参数拆成单个已知短名；带值的短名只能收尾，否则后面的字符没位置取值 */
function expandShortFlags(tokens, known, terminator) {
    const expanded = [];
    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        if (terminator && !token.quoted && token.value === '--') {
            expanded.push(...tokens.slice(i));
            break;
        }
        if (!isShortCluster(token, known)) {
            expanded.push(token);
            continue;
        }
        for (const letter of token.value.slice(1)) {
            expanded.push({ value: `-${letter}`, quoted: false, offset: token.offset });
        }
    }
    return expanded;
}
function isShortCluster(token, known) {
    if (token.quoted)
        return false;
    const value = token.value;
    if (!value.startsWith('-') || value.startsWith('--') || value.length < 3)
        return false;
    if (value.includes('='))
        return false;
    const name = value.slice(1);
    // 整体就是一个已知名字（含 `-dir` 这种单横线长名）时不拆
    if (known.some((item) => item.name === name || item.alias === name))
        return false;
    for (let i = 1; i < value.length; i += 1) {
        const option = known.find((item) => item.alias === value[i]);
        if (option === undefined)
            return false;
        if (option.kind === 'value' && i !== value.length - 1)
            return false;
    }
    return true;
}
export function parseArgs(raw, spec) {
    const words = [];
    const flags = new Set();
    const values = new Map();
    const lists = new Map();
    const usage = usageHint(spec.command);
    const fail = (message) => {
        throw new ArgError(message + usage);
    };
    const missingValue = (option, written) => {
        if (option.missing !== undefined)
            throw new ArgError(option.missing);
        return fail(`⚠️ ${written} 后要跟值`);
    };
    const { tokens, error } = tokenize(raw);
    if (error !== undefined)
        throw new ArgError(`${QUOTE_OPEN_TEXT}${usage}`);
    const known = spec.options ?? [];
    const queue = expandShortFlags(tokens, known, spec.terminator === true);
    let rest;
    for (let i = 0; i < queue.length; i += 1) {
        const token = queue[i];
        if (token.quoted || !looksLikeParam(token)) {
            if (token.value === '')
                continue;
            words.push(token.value);
            continue;
        }
        if (spec.terminator === true && token.value === '--') {
            rest = raw.slice(token.offset + 2).trimStart();
            break;
        }
        const eq = token.value.indexOf('=');
        const name = (eq === -1 ? token.value : token.value.slice(0, eq)).replace(/^--?/, '');
        const option = known.find((item) => item.name === name || item.alias === name);
        if (option === undefined)
            return fail(`⚠️ 未知参数: ${token.value}`);
        const kind = option.kind ?? 'flag';
        const inline = eq === -1 ? undefined : token.value.slice(eq + 1);
        if (kind === 'flag') {
            // 开关不接值：`--worktree=1` 是写错，不猜成开着
            if (inline !== undefined)
                return fail(`⚠️ 未知参数: ${token.value}`);
            flags.add(option.name);
            continue;
        }
        let value = inline;
        if (value === undefined) {
            const next = queue[i + 1];
            // 值不能缺，也不能紧跟另一个参数（`--dir -w` 是写错，不把 -w 当路径）
            if (next === undefined || next.value === '' || looksLikeParam(next)) {
                return missingValue(option, token.value);
            }
            value = next.value;
            i += 1;
        }
        if (value === '')
            return missingValue(option, token.value);
        if (kind === 'value') {
            values.set(option.name, value);
            continue;
        }
        const names = value.split(',').map((item) => item.trim()).filter((item) => item !== '');
        if (names.length === 0)
            return missingValue(option, token.value);
        const collected = lists.get(option.name);
        if (collected === undefined)
            lists.set(option.name, names);
        else
            collected.push(...names);
    }
    const options = {};
    for (const option of known) {
        const kind = option.kind ?? 'flag';
        if (kind === 'flag') {
            options[option.name] = flags.has(option.name) ? true : (option.default ?? false);
            continue;
        }
        if (kind === 'list') {
            options[option.name] = lists.get(option.name) ?? option.default;
            continue;
        }
        const written = values.get(option.name);
        if (written === undefined) {
            options[option.name] = option.default;
            continue;
        }
        options[option.name] = option.convert === undefined ? written : option.convert(written);
    }
    return rest === undefined ? { options, words } : { options, words, rest };
}
//# sourceMappingURL=args.js.map