import { statSync } from 'node:fs';
import { join } from 'node:path';
import { actionRow, commandLinkRaw } from "../format/inline.js";
import { diffCommandFor, getCommandFor } from "../file-links.js";
import { pageLinks, pageSlice } from "./paging.js";
import { changeKind } from "./git-status.js";
function isRegularFile(absolute) {
    try {
        return statSync(absolute).isFile();
    }
    catch {
        return false;
    }
}
const CHANGE_LETTER = {
    added: 'A',
    deleted: 'D',
    renamed: 'R',
    modified: 'M',
};
/** 单文件回执与改动清单共用这一行，两处不各写一套。 */
export function renderChangeLine(line, isFile = isRegularFile, session) {
    const label = line.kind === 'renamed' && line.from !== undefined
        ? `${line.path}（原 ${line.from}）`
        : line.path;
    const parts = [commandLinkRaw(diffCommandFor(line.absolute, session?.directory, session?.id), label)];
    if (line.kind !== 'deleted' && isFile(line.absolute)) {
        const command = getCommandFor(line.absolute, session?.directory, session?.id);
        parts.push(commandLinkRaw(command, '完整文件'));
    }
    return `${CHANGE_LETTER[line.kind]} ${parts.join('  ')}`;
}
function renderLine(root, file, isFile, session) {
    return renderChangeLine({
        path: file.path,
        absolute: join(root, file.path),
        kind: changeKind(file),
        from: file.from,
    }, isFile, session);
}
/** 没有改动返回 undefined（调用方据此不发消息）。 */
export function renderGitSummary(state, options) {
    const files = [...state.files].sort((left, right) => left.path.localeCompare(right.path));
    if (files.length === 0)
        return undefined;
    const limit = Math.max(1, Math.floor(options.maxFiles));
    const isFile = options.isFile ?? isRegularFile;
    if (options.page !== undefined) {
        const shown = pageSlice(files, options.page, options.pageSize ?? limit);
        const paged = [options.header ?? `📝 ${files.length} 个文件有改动`];
        for (const file of shown.shown) {
            paged.push(renderLine(state.root, file, isFile, options.session));
        }
        const nav = options.pageCommand === undefined
            ? []
            : pageLinks(shown.page, shown.pages, options.pageCommand);
        if (nav.length > 0)
            paged.push('', actionRow(...nav));
        return paged.join('\n');
    }
    const lines = [options.header ?? `📝 ${files.length} 个文件有改动`];
    for (const file of files.slice(0, limit)) {
        lines.push(renderLine(state.root, file, isFile, options.session));
    }
    const hidden = files.length - Math.min(limit, files.length);
    if (hidden > 0)
        lines.push(`· …另有 ${hidden} 个`);
    return lines.join('\n');
}
//# sourceMappingURL=git-summary.js.map