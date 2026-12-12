/**
 * Markdown 文本切分：只处理文本与长度，不认平台行内语法；尖括号片段按不可切分保护。
 */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const GFM_TABLE_LINE = /^\|.+\|$/;
const GFM_TABLE_SEP = /^\|[\s:|-]+\|$/;
function joinedLength(lines) {
    if (lines.length === 0)
        return 0;
    let total = lines.length - 1;
    for (const line of lines)
        total += line.length;
    return total;
}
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
function isTableStart(lines, i) {
    const head = lines[i];
    const sep = lines[i + 1];
    return (head !== undefined &&
        sep !== undefined &&
        GFM_TABLE_LINE.test(head) &&
        GFM_TABLE_SEP.test(sep) &&
        sep.includes('-'));
}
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
function cutLine(line, budget) {
    let cut = Math.max(1, Math.min(budget, line.length));
    const open = line.lastIndexOf('<', cut - 1);
    const close = line.lastIndexOf('>', cut - 1);
    if (open > close) {
        if (open > 0) {
            cut = open;
        }
        else {
            const end = line.indexOf('>', cut - 1);
            cut = end === -1 ? cut : end + 1;
        }
    }
    return line.slice(0, cut);
}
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
    const line = lines[0];
    const parts = hardSplit(line, budget);
    return { piece: [parts[0]], rest: [...parts.slice(1), ...lines.slice(1)] };
}
function splitFenceBlock(lines, budget) {
    const open = lines[0];
    const mark = fenceMark(open);
    if (mark === null)
        return splitTextBlock(lines, budget);
    const last = lines[lines.length - 1];
    const closing = lines.length > 1 && isFenceClose(last, mark) ? last : null;
    const body = lines.slice(1, closing === null ? lines.length : lines.length - 1);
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
    const line = rows[0];
    const room = budget - joinedLength(head) - 1;
    if (room < 1)
        return splitTextBlock(lines, budget);
    const part = cutLine(line, room);
    return { piece: [...head, part], rest: [...head, line.slice(part.length), ...rows.slice(1)] };
}
function splitBlock(kind, lines, budget) {
    if (kind === 'fence')
        return splitFenceBlock(lines, budget);
    if (kind === 'table')
        return splitTableBlock(lines, budget);
    return splitTextBlock(lines, budget);
}
const SENTENCE_END = new Set(['。', '！', '？', '；', '…']);
const SENTENCE_END_ASCII = new Set(['!', '?', ';', '.']);
const CLOSING_MARK = new Set(['”', '’', '"', "'", '）', ')', '】', ']', '》', '」', '』', '〉']);
function sentenceCut(text, max) {
    const end = Math.min(max, text.length);
    let cut = 0;
    for (let i = 0; i < end; i++) {
        const ch = text[i];
        let boundary = SENTENCE_END.has(ch);
        if (!boundary && SENTENCE_END_ASCII.has(ch)) {
            const next = text[i + 1];
            boundary = next === undefined || /\s/.test(next);
        }
        if (!boundary)
            continue;
        let j = i + 1;
        while (j < end && CLOSING_MARK.has(text[j]))
            j++;
        const open = text.lastIndexOf('<', j - 1);
        const close = text.lastIndexOf('>', j - 1);
        if (open > close)
            continue;
        cut = j;
    }
    return cut;
}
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
    const packText = (lines) => {
        let rest = [...lines];
        while (rest.length > 0) {
            const room = current.length === 0 ? budget : budget - joinedLength(current) - 1;
            if (room < 1) {
                flush();
                continue;
            }
            const first = rest[0];
            if (first.length > room) {
                const cut = sentenceCut(first, room);
                if (cut > 0) {
                    current.push(first.slice(0, cut));
                    rest = [first.slice(cut), ...rest.slice(1)];
                    flush();
                    continue;
                }
                if (current.length > 0) {
                    flush();
                    continue;
                }
                if (first.length <= limit) {
                    current = [first];
                    rest = rest.slice(1);
                    continue;
                }
                const pieces = hardSplit(first, budget);
                rest = rest.slice(1);
                for (const piece of pieces.slice(0, -1)) {
                    current = [piece];
                    flush();
                }
                current = [pieces[pieces.length - 1]];
                continue;
            }
            let take = 1;
            let length = first.length;
            while (take < rest.length) {
                const next = rest[take];
                if (length + 1 + next.length > room)
                    break;
                length += 1 + next.length;
                take++;
            }
            current.push(...rest.slice(0, take));
            rest = rest.slice(take);
            if (rest.length > 0)
                flush();
        }
    };
    for (const block of blocks) {
        if (block.kind === 'text') {
            packText(block.lines);
            continue;
        }
        const blockLength = joinedLength(block.lines);
        if (blockLength <= limit) {
            if (current.length === 0) {
                current = [...block.lines];
                continue;
            }
            if (joinedLength(current) + 1 + blockLength <= budget) {
                current.push(...block.lines);
                continue;
            }
            flush();
            current = [...block.lines];
            continue;
        }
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
/** 代码块与表格整块保留；拆出的每片围栏成对、表格带表头。 */
export function chunkMarkdownText(text, limit) {
    if (text.length <= limit)
        return [text];
    const blocks = parseBlocks(text.split('\n'));
    const packed = packBlocks(blocks, limit);
    const balanced = packed.length > 1 ? balanceBlocks(blocks, limit, packed.length) : [];
    const chunks = (balanced.length > 0 ? balanced : packed).map((lines) => lines.join('\n'));
    return chunks.length > 0 ? chunks : [text];
}
export function splitForLimit(text, limit) {
    return splitByLimit(text, Math.max(1, Math.floor(limit)));
}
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
            else {
                const end = rest.indexOf('>', cut - 1);
                cut = end === -1 ? size : end + 1;
            }
        }
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut);
    }
    if (rest !== '')
        chunks.push(rest);
    return chunks;
}
//# sourceMappingURL=markdown-chunk.js.map