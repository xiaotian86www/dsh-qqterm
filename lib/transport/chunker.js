/**
 * Markdown 文本切分器
 *
 * QQ 单条消息有字符数限制（约 5000），需要在合适边界切分：
 * 先把正文切成结构块（围栏代码块、GFM 表格、连续正文），再按上限装箱。
 * 结构块只要自己放得进一片就整块保留，放不下才另起一片或按结构拆开——
 * 拆开的每一片仍然自成一段合法 markdown（围栏成对、表格带表头）。
 */
/** 围栏代码块的开头：```js / ~~~，最多三格缩进 */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** 围栏代码块的收尾：同一字符、不短于开头、行尾只有空白 */
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const GFM_TABLE_LINE = /^\|.+\|$/;
/** 表头下面的分隔行（| --- | --- |）：有它才把上一行当表头 */
const GFM_TABLE_SEP = /^\|[\s:|-]+\|$/;
/** 行内指令标签：QQ 端把它渲染成按钮本身，不算可读正文 */
const INLINE_TAG = /<qqbot-cmd-input\b[^>]*\/>/g;
/** 行内指令标签的开头：片首的 `<` 只有它是标签时才整条保留 */
const INLINE_TAG_OPEN = '<qqbot-cmd-input';
/** 几行拼起来的字符数（按 `\n` 连接后的长度，与实际发出的文本一致） */
function joinedLength(lines) {
    if (lines.length === 0)
        return 0;
    let total = lines.length - 1;
    for (const line of lines)
        total += line.length;
    return total;
}
/** 行首的围栏标记；不是围栏返回 null */
function fenceMark(line) {
    const match = line.match(FENCE_OPEN);
    if (!match)
        return null;
    const mark = match[1];
    // 反引号围栏的说明文字里不能再有反引号，否则按普通正文处理
    if (mark[0] === '`' && match[2].includes('`'))
        return null;
    return mark;
}
/** 这一行是不是该围栏的收尾 */
function isFenceClose(line, mark) {
    const match = line.match(FENCE_CLOSE);
    return match !== null && match[1][0] === mark[0] && match[1].length >= mark.length;
}
/** 从第 i 行起是不是一张 GFM 表格：表头 + 分隔行 */
function isTableStart(lines, i) {
    const head = lines[i];
    const sep = lines[i + 1];
    return (head !== undefined &&
        sep !== undefined &&
        GFM_TABLE_LINE.test(head) &&
        GFM_TABLE_SEP.test(sep) &&
        sep.includes('-'));
}
/** 把整篇文本切成结构块：围栏代码块、表格、连续正文（空行单独成块） */
function parseBlocks(lines) {
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const mark = fenceMark(line);
        if (mark !== null) {
            const body = [];
            let j = i + 1;
            let closed = false;
            while (j < lines.length) {
                if (isFenceClose(lines[j], mark)) {
                    closed = true;
                    j++;
                    break;
                }
                body.push(lines[j]);
                j++;
            }
            blocks.push({ kind: 'fence', lines: closed ? [line, ...body, lines[j - 1]] : [line, ...body] });
            i = j;
            continue;
        }
        if (isTableStart(lines, i)) {
            const table = [lines[i], lines[i + 1]];
            let j = i + 2;
            while (j < lines.length && GFM_TABLE_LINE.test(lines[j])) {
                table.push(lines[j]);
                j++;
            }
            blocks.push({ kind: 'table', lines: table });
            i = j;
            continue;
        }
        if (line.trim() === '') {
            blocks.push({ kind: 'text', lines: [line] });
            i++;
            continue;
        }
        // 连续正文：遇到空行、代码块开头或表格开头就断开
        const paragraph = [];
        while (i < lines.length) {
            const current = lines[i];
            if (current.trim() === '')
                break;
            if (paragraph.length > 0 && fenceMark(current) !== null)
                break;
            if (paragraph.length > 0 && isTableStart(lines, i))
                break;
            paragraph.push(current);
            i++;
        }
        blocks.push({ kind: 'text', lines: paragraph });
    }
    return blocks;
}
/** 一行按上限硬切；切点落进行内标签就往前退到标签开头 */
function cutLine(line, budget) {
    let cut = Math.max(1, Math.min(budget, line.length));
    const open = line.lastIndexOf('<', cut - 1);
    const close = line.lastIndexOf('>', cut - 1);
    if (open > close && open > 0)
        cut = open;
    return line.slice(0, cut);
}
/** 正文块切片：按行装，首行都放不下才按字符切 */
function splitTextBlock(lines, budget) {
    const piece = [];
    let index = 0;
    while (index < lines.length) {
        if (joinedLength([...piece, lines[index]]) <= budget) {
            piece.push(lines[index]);
            index++;
            continue;
        }
        break;
    }
    if (piece.length > 0)
        return { piece, rest: lines.slice(index) };
    // 首行本身就超上限：交给硬切，切点会避开行内标签
    const line = lines[0];
    const parts = hardSplit(line, budget);
    return { piece: [parts[0]], rest: [...parts.slice(1), ...lines.slice(1)] };
}
/** 代码块切片：每片自带围栏，下一片重写开头 */
function splitFenceBlock(lines, budget) {
    const open = lines[0];
    const mark = fenceMark(open);
    const last = lines[lines.length - 1];
    const closing = lines.length > 1 && isFenceClose(last, mark) ? last : null;
    const body = lines.slice(1, closing === null ? lines.length : lines.length - 1);
    // 没有收尾围栏时补一条合成的：每片都得是完整代码块
    const close = closing ?? mark.charAt(0).repeat(mark.length);
    if (joinedLength([open, close]) + 1 > budget)
        return splitTextBlock(lines, budget);
    const take = [];
    let index = 0;
    while (index < body.length) {
        if (joinedLength([open, ...take, body[index], close]) <= budget) {
            take.push(body[index]);
            index++;
            continue;
        }
        break;
    }
    const restBody = body.slice(index);
    if (restBody.length === 0)
        return { piece: [...lines], rest: [] };
    if (take.length === 0) {
        // 第一行就超：切这一行，切出来的头段仍留在同一个代码块里
        const line = body[0];
        const room = budget - joinedLength([open, close]) - 1;
        if (room < 1)
            return splitTextBlock(lines, budget);
        const part = cutLine(line, room);
        return {
            piece: [open, part, close],
            rest: [open, line.slice(part.length), ...body.slice(1), ...(closing === null ? [] : [closing])],
        };
    }
    return {
        piece: [open, ...take, close],
        rest: [open, ...restBody, ...(closing === null ? [] : [closing])],
    };
}
/** 表格切片：每片重复表头与分隔行 */
function splitTableBlock(lines, budget) {
    const head = [lines[0], lines[1]];
    const rows = lines.slice(2);
    if (joinedLength(head) + 1 >= budget)
        return splitTextBlock(lines, budget);
    const take = [];
    let index = 0;
    while (index < rows.length) {
        if (joinedLength([...head, ...take, rows[index]]) <= budget) {
            take.push(rows[index]);
            index++;
            continue;
        }
        break;
    }
    const restRows = rows.slice(index);
    if (restRows.length === 0)
        return { piece: [...lines], rest: [] };
    if (take.length > 0) {
        return { piece: [...head, ...take], rest: [...head, ...restRows] };
    }
    // 一行都放不下：切这一行，下一片仍然带表头
    const line = rows[0];
    const room = budget - joinedLength(head) - 1;
    if (room < 1)
        return splitTextBlock(lines, budget);
    const part = cutLine(line, room);
    return { piece: [...head, part], rest: [...head, line.slice(part.length), ...rows.slice(1)] };
}
/** 按块类型切片 */
function splitBlock(kind, lines, budget) {
    if (kind === 'fence')
        return splitFenceBlock(lines, budget);
    if (kind === 'table')
        return splitTableBlock(lines, budget);
    return splitTextBlock(lines, budget);
}
/**
 * 按预算装箱：结构块放得下就整块留着，放不下就换片，
 * 只有单块本身超上限时才拆（拆出的每片仍自洽）。
 *
 * limit 是硬上限，每片不能超过它；target 是软预算，只用来提前换片，
 * 让各片长度接近——结构块比软预算大时仍整块保留，不为了均匀硬切。
 */
function packBlocks(blocks, limit, target = limit) {
    const budget = Math.max(1, Math.min(Math.floor(target), limit));
    const chunks = [];
    let current = [];
    const flush = () => {
        if (current.length > 0) {
            chunks.push(current);
            current = [];
        }
    };
    for (const block of blocks) {
        const blockLength = joinedLength(block.lines);
        if (blockLength <= limit) {
            if (current.length === 0)
                current = [...block.lines];
            else if (joinedLength(current) + 1 + blockLength <= budget)
                current.push(...block.lines);
            else {
                flush();
                current = [...block.lines];
            }
            continue;
        }
        // 单块超上限：先把当前片剩余空间填满，再按软预算一片片切
        let rest = [...block.lines];
        while (rest.length > 0) {
            const room = current.length > 0 ? budget - joinedLength(current) - 1 : budget;
            if (room < 1) {
                flush();
                continue;
            }
            const { piece, rest: remain } = splitBlock(block.kind, rest, room);
            if (piece.length === 0)
                break;
            if (current.length > 0)
                current.push(...piece);
            else
                current = [...piece];
            rest = remain;
            if (rest.length > 0)
                flush();
        }
    }
    flush();
    return chunks;
}
/** 片数固定后，找最小的软预算让片数不增加，把各片长度摊平 */
function balanceBlocks(blocks, limit, count) {
    let low = 1;
    let high = limit;
    let best = [];
    while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const chunks = packBlocks(blocks, limit, mid);
        if (chunks.length <= count) {
            best = chunks;
            high = mid - 1;
        }
        else {
            low = mid + 1;
        }
    }
    return best.length === count ? best : [];
}
/**
 * 按结构块装箱后切分 Markdown 文本
 *
 * - 代码块、表格能整块放进一片就不切开
 * - 放不下时另起一片（不为了填满而切结构）
 * - 单块超上限才拆，拆出的每片围栏成对、表格带表头
 */
export function chunkMarkdownText(text, limit) {
    if (text.length <= limit)
        return [text];
    const blocks = parseBlocks(text.split('\n'));
    // 先按硬上限装箱拿到最少片数，再按这个片数把长度摊平
    const packed = packBlocks(blocks, limit);
    const balanced = packed.length > 1 ? balanceBlocks(blocks, limit, packed.length) : [];
    const chunks = (balanced.length > 0 ? balanced : packed).map((lines) => lines.join('\n'));
    return chunks.length > 0 ? chunks : [text];
}
/**
 * 按上限切分整条消息（含装饰），保证每片不超过 limit 且不丢字符。
 *
 * 先按结构块切；单行本身超长时再按字符硬切，
 * 硬切点落在行内标签（`<qqbot-cmd-input …/>`）里就往前退到标签开头。
 * 切分只看边界，不认首尾装饰，也不为末片可读性再拆结构块。
 */
export function splitForLimit(text, limit) {
    return splitByLimit(text, Math.max(1, Math.floor(limit)));
}
/** 按边界切 + 超长行硬切，不做可读性回填 */
function splitByLimit(text, size) {
    if (text.length <= size)
        return [text];
    const chunks = [];
    for (const chunk of chunkMarkdownText(text, size)) {
        if (chunk.length <= size)
            chunks.push(chunk);
        else
            chunks.push(...hardSplit(chunk, size));
    }
    return chunks;
}
/** 超长行的字符硬切：退到标签边界，避免把行内标签切成两半 */
function hardSplit(text, size) {
    const chunks = [];
    let rest = text;
    while (rest.length > size) {
        let cut = size;
        const open = rest.lastIndexOf('<', cut - 1);
        const close = rest.lastIndexOf('>', cut - 1);
        if (open > close) {
            if (open > 0) {
                cut = open;
            }
            else if (rest.startsWith(INLINE_TAG_OPEN)) {
                // 标签从片首开始：整条标签必须留在同一片，切点挪到标签之后
                const tagEnd = rest.indexOf('/>', cut - 1);
                // 没有收尾说明这条标签本身就是残片，不切，交给上层按超长告知
                if (tagEnd === -1)
                    break;
                cut = tagEnd + 2;
            }
        }
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut);
    }
    if (rest !== '')
        chunks.push(rest);
    return chunks;
}
/** 文本里最长的一条行内指令标签：减半重切时切点不能比它短 */
export function longestInlineTag(text) {
    let longest = 0;
    for (const match of text.matchAll(INLINE_TAG))
        longest = Math.max(longest, match[0].length);
    return longest;
}
/**
 * 只有开标签、没有 `/>` 收尾的残片会被 QQ 当成一条没写完的属性，整段按字面渲染。
 * 去掉开头的 `<` 让它回到纯文本：内容一个字不丢，只是不再尝试渲染成按钮。
 */
export function defuseDanglingTag(text) {
    const opener = '<qqbot-cmd-input';
    let result = text;
    let index = result.indexOf(opener);
    while (index !== -1) {
        const end = result.indexOf('/>', index + opener.length);
        if (end === -1) {
            return result.slice(0, index) + 'qqbot-cmd-input' + result.slice(index + opener.length);
        }
        index = result.indexOf(opener, end + 2);
    }
    return result;
}
//# sourceMappingURL=chunker.js.map