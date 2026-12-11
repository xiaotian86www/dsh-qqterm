/**
 * Markdown 文本切分
 *
 * 平台的单条消息有字符数上限，发送前要按可读边界切分：先把正文切成结构块
 * （围栏代码块、GFM 表格、连续正文），再按上限装箱。代码块与表格只要自己放得进
 * 一片就整块保留，放不下才另起一片或按结构拆开——拆开的每一片仍然自成一段合法
 * markdown（围栏成对、表格带表头）。连续正文的不可再分单位是一句话：填不满当前片
 * 时在句末切开续到下一片，找不到句末才整行换片。
 *
 * 这里只处理文本与长度，不认识任何平台的行内语法：尖括号片段（如按钮标签）
 * 一律按不可切分的片段保护，切点退到片段边界。平台专属的识别与改写留在平台层，
 * 不要加进本文件。
 */
/** 围栏代码块的开头：```js / ~~~，最多三格缩进 */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** 围栏代码块的收尾：同一字符、不短于开头、行尾只有空白 */
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const GFM_TABLE_LINE = /^\|.+\|$/;
/** 表头下面的分隔行（| --- | --- |）：有它才把上一行当表头 */
const GFM_TABLE_SEP = /^\|[\s:|-]+\|$/;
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
/**
 * 给停在未闭合围栏里的正文补一条收尾围栏。
 *
 * 模型正文末尾若留着未闭合的围栏，之后拼进来的入口、署名与分片都会被吞进代码块；
 * 进入发送链前先封口。只追加一行同字符、同长度的闭合标记，不改动已有行，
 * 已闭合的文本原样返回。
 */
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
/**
 * 一行按上限切；尖括号片段不切开。
 *
 * 切点落进片段就退到片段开头；片段从行首开始时整条留在这一片——
 * 这时可能超出软预算，调用方按上限兜底（放不进任何一片的片段由平台层在切分前降级）。
 */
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
            // 找不到收尾说明片段本身就残缺或超过上限：只能按预算切
            cut = end === -1 ? cut : end + 1;
        }
    }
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
    // 首行本身就超上限：交给硬切，切点会避开尖括号片段
    const line = lines[0];
    const parts = hardSplit(line, budget);
    return { piece: [parts[0]], rest: [...parts.slice(1), ...lines.slice(1)] };
}
/** 代码块切片：每片自带围栏，下一片重写开头 */
function splitFenceBlock(lines, budget) {
    const open = lines[0];
    // 上一片可能已经把围栏头切完，剩下的内容首行不再是围栏标记：当正文接着切
    const mark = fenceMark(open);
    if (mark === null)
        return splitTextBlock(lines, budget);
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
/** 句末标点：中文标点直接成句；ASCII 标点后还须跟空白或行尾 */
const SENTENCE_END = new Set(['。', '！', '？', '；', '…']);
const SENTENCE_END_ASCII = new Set(['!', '?', ';', '.']);
/** 句末后面的收尾符号：切点落在它们之后，不把右引号甩到下一片 */
const CLOSING_MARK = new Set(['”', '’', '"', "'", '）', ')', '】', ']', '》', '」', '』', '〉']);
/**
 * 一行里不超过 max 的最后一个句末位置；找不到句末返回 0。
 * 句末落在尖括号片段里时不用这个切点，继续往前找。
 */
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
/**
 * 按预算装箱。
 *
 * 正文的不可再分单位是一句话：一行放进当前片还差一点时，就在句末切开续到下一片；
 * 找不到句末就整行换片，不为了填满而切断一句话。代码块、表格仍整块保留，
 * 只有块本身超过硬上限才按结构拆（拆出的每片仍自成合法 markdown）。
 *
 * limit 是硬上限，每片不能超过它；target 是软预算，决定换片位置，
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
    // 正文按行装，一行放不下就按句末切：整段正文不再是一个原子块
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
                // 放不下完整一句：整行换片；空片仍放不下才按硬上限硬切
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
            // 整行放得下：接着往后装，直到下一行装不进去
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
        // 结构块超上限：先把当前片剩余空间填满，再按软预算一片片切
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
 * - 正文按行装，一行放不下就在句末切，不把整段正文当原子块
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
 * 按上限切分整条文本，保证每片不超过 limit 且不丢字符。
 *
 * 先按结构块切；单行本身超长时再按字符硬切，
 * 硬切点落在尖括号片段（如行内标签）里就往前退到片段开头。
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
/** 超长行的字符硬切：退到尖括号片段边界，避免把行内标签切成两半 */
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
                // 片段从片首开始：整条留在同一片，切点挪到片段之后
                const end = rest.indexOf('>', cut - 1);
                // 没有收尾的尖括号就当普通正文切；片段本身超长也不能让整片无限长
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