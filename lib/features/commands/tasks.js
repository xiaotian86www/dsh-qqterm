import { sessionLinkRow, sessionTargetLabel } from "../session-source.js";
import { cleanInline, actionRow } from "../format/inline.js";
import { ArgError, parseArgs, usageHint } from "./args.js";
import { openTargetSession, shortId } from "./sessions.js";
import { PAGE_SIZE, pageCount, pageLinks, pageOutOfRange, pageSlice } from "./paging.js";
import { errorMessage } from "../../errors.js";
const USAGE = [
    '### 📖 /tasks 用法',
    '',
    '`/tasks [页码]` 查看当前会话的任务列表',
    '`/tasks <id> [页码]` 查看指定会话的任务列表',
].join('\n');
const STATUS_EMOJI = {
    done: '✅',
    active: '⚡',
    pending: '⏳',
    paused: '⏸️',
    blocked: '⛔',
};
function taskTitle(raw) {
    return cleanInline(raw) || '未命名任务';
}
function progressLine(list) {
    if (list.tasks.length === 0)
        return undefined;
    const done = list.tasks.filter((task) => task.status === 'done').length;
    return `**进度**: 已完成 ${done} 个`;
}
/** 任务在整棵树里的多级序号：顶层 1、2，子任务接在父序号后成为 1.1、1.1.1。 */
function taskNumbers(tasks) {
    const counters = [];
    return tasks.map((task) => {
        const depth = Math.min(Math.max(0, Math.trunc(task.depth)), counters.length);
        counters.length = Math.min(counters.length, depth + 1);
        counters[depth] = (counters[depth] ?? 0) + 1;
        return counters.join('.');
    });
}
function pageCommand(target, page) {
    return target === undefined ? `/tasks ${page}` : `/tasks ${target} ${page}`;
}
export async function renderTaskList(manager, record, list, page, target) {
    const total = list.tasks.length;
    const lines = [`### 📋 任务（${total} 个）`, ''];
    const footer = record === undefined
        ? []
        : [
            '',
            sessionLinkRow(record.sessionId, {
                inspectable: true,
                referenceable: manager.sessionReferencesAvailable(),
                pull: true,
                resumable: !manager.isCurrentSession(record.sessionId),
            }),
        ];
    if (record !== undefined) {
        const title = await manager.sessionTitle(record.sessionId);
        lines.push(`**会话**: ${sessionTargetLabel(record.sessionId, title)}`);
        if (list.kind === 'timeline') {
            const titleText = cleanInline(list.title);
            if (titleText !== '')
                lines.push(`**任务树**: ${titleText}`);
        }
        const progress = progressLine(list);
        if (progress !== undefined)
            lines.push(progress);
        lines.push('');
    }
    if (total === 0) {
        lines.push('还没有任务');
        lines.push(...footer);
        return lines.join('\n');
    }
    const pages = pageCount(total);
    if (page < 1 || page > pages) {
        const notice = pageOutOfRange(page, pages, (next) => pageCommand(target, next));
        return footer.length === 0 ? notice : `${notice}\n${footer.join('\n')}`;
    }
    const shown = pageSlice(list.tasks, page);
    // 序号按整棵树算，翻页后仍接着父任务的层级编号，读者能知道自己在计划中的位置。
    const numbers = taskNumbers(list.tasks);
    const offset = (shown.page - 1) * PAGE_SIZE;
    for (const [index, task] of shown.shown.entries()) {
        lines.push(`${numbers[offset + index]}. ${taskTitle(task.title)} · ${STATUS_EMOJI[task.status]}`);
    }
    const nav = pageLinks(shown.page, shown.pages, (next) => pageCommand(target, next));
    if (nav.length > 0)
        lines.push('', actionRow(...nav));
    lines.push(...footer);
    return lines.join('\n');
}
export function tasksCommand({ manager, logger }) {
    return {
        name: 'tasks',
        group: '会话',
        description: '查看任务列表',
        usage: USAGE,
        handler: async (cmdCtx) => {
            let parsed;
            try {
                parsed = parseArgs((cmdCtx.raw ?? '').trim(), { command: 'tasks' });
            }
            catch (error) {
                if (!(error instanceof ArgError))
                    throw error;
                return error.message;
            }
            const words = parsed.words;
            let targetArg;
            let page = 1;
            if (words[0] !== undefined && /^\d+$/.test(words[0])) {
                if (words.length > 1)
                    return `⚠️ 页码之后不能再接参数${usageHint('tasks')}`;
                page = Number(words[0]);
            }
            else {
                targetArg = words[0];
                const pageArg = words[1];
                if (pageArg !== undefined) {
                    if (!/^\d+$/.test(pageArg))
                        return `⚠️ 页码必须是正整数${usageHint('tasks')}`;
                    page = Number(pageArg);
                }
                if (words.length > 2)
                    return `⚠️ 只能给一个会话和一页${usageHint('tasks')}`;
            }
            let sessionId;
            if (targetArg !== undefined) {
                const opened = await openTargetSession(manager, targetArg, '查看任务列表');
                if (!opened.ok)
                    return opened.text;
                sessionId = opened.record.sessionId;
            }
            try {
                const record = manager.getSessionRecord(sessionId);
                const list = (record === undefined ? undefined : manager.taskListOf(record.sessionId))
                    ?? { kind: 'empty', tasks: [] };
                const target = targetArg === undefined || record === undefined ? undefined : `#${shortId(record.sessionId)}`;
                return renderTaskList(manager, record, list, page, target);
            }
            catch (err) {
                const message = errorMessage(err);
                logger?.warn(`/tasks 失败: ${message}`);
                return `⚠️ 读取任务列表失败: ${message}`;
            }
        },
    };
}
//# sourceMappingURL=tasks.js.map