import { num } from "../format/num.js";
import { sessionLinkRow, sessionTargetLabel, } from "../session-source.js";
import { effortLabel } from "../format/effort-label.js";
import { presetLabel } from "./permission.js";
import { openTargetSession, RUNNING_MARK, WAITING_MARK, sessionActivity, } from "./sessions.js";
import { ArgError, parseArgs, usageHint } from "./args.js";
import { errorMessage } from "../../errors.js";
function renderContext(ctx) {
    const { used, window } = ctx;
    if (used !== undefined && window !== undefined && window > 0) {
        const pct = ((used / window) * 100).toFixed(1);
        return `${num(used)} / ${num(window)}（${pct}%，剩 ${num(Math.max(0, window - used))}）`;
    }
    if (used !== undefined)
        return `${num(used)}（窗口未上报）`;
    if (window !== undefined)
        return `窗口 ${num(window)}（还没有请求）`;
    return undefined;
}
function formatDuration(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    if (total < 60)
        return `${total}s`;
    if (total < 3600) {
        const minutes = Math.floor(total / 60);
        const seconds = total % 60;
        return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
    }
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return minutes === 0 ? `${hours}h` : `${hours}h${minutes}m`;
}
function pendingActionText(action) {
    switch (action) {
        case 'question': return '等待回答';
        case 'approval': return '等待审批';
    }
}
function renderState(progress) {
    if (!progress)
        return `${RUNNING_MARK} 生成中`;
    const parts = [];
    if (progress.step !== undefined)
        parts.push(`第 ${progress.step} 步`);
    // elapsedMs 是本轮从 turn-start 起的累计时间；标「共」避免被读成当前这一步的耗时
    parts.push(`共 ${formatDuration(progress.elapsedMs)}`);
    parts.push(progress.waiting === 'tool'
        ? (progress.toolName ? `正在 \`${progress.toolName}\`` : '正在执行工具')
        : '等待模型响应');
    parts[0] = `${RUNNING_MARK} ${parts[0]}`;
    return parts.join(' · ');
}
/** 重试退避单独一行：它和「在等什么」不是同一件事，混进状态会看不清还要等多久 */
function renderRetry(progress) {
    if (!progress.retry)
        return undefined;
    const remaining = progress.retry.since + progress.retry.delayMs - Date.now();
    return `**重试**: 第 ${progress.retry.attempt} 次 · ${remaining > 0 ? `${formatDuration(remaining)} 后重发` : '正在重发'}`;
}
async function renderStatus(manager, sessionId) {
    // getStatus 会多扫一遍事件算没人读的消息数；状态卡只需要记录与生效模型
    const record = manager.getSessionRecord(sessionId);
    const route = manager.getEffectiveModel(sessionId);
    const active = record !== undefined;
    const displaySessionId = record?.sessionId;
    const lines = ['### 📊 会话状态', ''];
    const running = displaySessionId !== undefined && manager.isRunningSession(displaySessionId);
    // 后台任务只属于已获取的会话：没有会话时不查，免得把宿主残留读成状态
    const jobs = active ? manager.liveJobCount(sessionId) : 0;
    const children = active ? await manager.runningChildCount(sessionId) : 0;
    const pending = active ? manager.pendingUserAction(sessionId) : undefined;
    const activity = sessionActivity(running, jobs, children, pending);
    if (record && displaySessionId) {
        const title = await manager.sessionTitle(displaySessionId);
        lines.push(`**会话**: ${sessionTargetLabel(displaySessionId, title)}`);
        // 后台任务与子会话数并进状态值，不另起一行：免得先读到「空闲」就以为什么都没跑
        const progress = activity === 'running'
            ? await manager.getTurnProgress(sessionId)
            : undefined;
        const waiting = [
            ...(jobs > 0 ? [`${jobs} 个后台任务`] : []),
            ...(children > 0 ? [`${children} 个子会话`] : []),
        ];
        const state = activity === 'running'
            ? renderState(progress)
            : activity === 'waiting'
                ? `${WAITING_MARK} 等待 ${waiting.join('、')}结束`
                : activity === 'waiting-user' && pending !== undefined
                    ? `${WAITING_MARK} ${pendingActionText(pending)}`
                    : '空闲';
        // 生成中或等用户操作时也并入后台任务与子会话数，不让用户以为只有主会话在跑
        const alongside = activity === 'running' || activity === 'waiting-user'
            ? [
                ...(jobs > 0 ? [`后台任务 ${jobs} 个正在运行`] : []),
                ...(children > 0 ? [`子会话 ${children} 个正在生成`] : []),
            ]
            : [];
        const alongsideSuffix = alongside.length > 0 ? `（${alongside.join('、')}）` : '';
        lines.push(`**状态**: ${state}${alongsideSuffix}`);
        if (activity === 'running' && progress) {
            const retry = renderRetry(progress);
            if (retry)
                lines.push(retry);
        }
    }
    else {
        // 说「新会话」而不是「未建立」：懒创建是后端省开销的实现，用户只需知道这是新会话
        const pending = [
            ...(manager.pendingWorktreeEnabled() ? ['工作树'] : []),
            ...(manager.pendingTeamEnabled() ? ['团队模式'] : []),
        ];
        lines.push(pending.length === 0 ? '**会话**: 新会话' : `**会话**: 新会话 · ${pending.join(' · ')}`);
    }
    const worktree = active ? manager.worktreeOf(sessionId) : undefined;
    // 树会话只显示树的分支，工作区行不重复主仓库的分支
    const workspace = await manager.chatWorkspaceInfo(sessionId).catch(() => undefined);
    if (workspace) {
        const missing = workspace.missing ? ' ⚠️ 目录已不存在' : '';
        // 没有工作区名（没有 registry）时只给路径，不拿末段目录名冒充
        const prefix = workspace.title === '' ? '' : `${workspace.title} · `;
        const short = workspace.shortId === undefined ? '' : `\`${workspace.shortId}\` · `;
        const branch = workspace.branch === undefined || worktree !== undefined
            ? ''
            : ` (\`${workspace.branch}\`)`;
        lines.push(`**工作区**: ${prefix}${short}\`${workspace.path}\`${branch}${missing}`);
    }
    if (worktree) {
        lines.push(`**工作树**: \`${worktree.path}\` (\`${worktree.branch}\`)`);
    }
    if (active) {
        const team = manager.teamEnabled(sessionId);
        if (team !== undefined)
            lines.push(`**团队**: ${team ? '开' : '关'}`);
    }
    // 没有会话时展示部署默认值（新建会话会用它），不另标默认
    if (route.model) {
        const effort = await manager.getEffortView(sessionId);
        const effortText = effort.current ? `（${effortLabel(effort.current)}）` : '';
        lines.push(`**模型**: ${route.provider}/${route.model}${effortText}`);
    }
    const preset = manager.getEffectivePreset(sessionId);
    if (preset)
        lines.push(`**Preset**: ${preset}`);
    const permission = manager.getPermissionPreset(sessionId);
    if (permission) {
        const entry = manager.listPermissionPresets().find((item) => item.id === permission);
        lines.push(`**权限**: ${presetLabel(permission, entry)}`);
    }
    else {
        // 宿主读不出权限（目录投影缺失等）时也保留字段，不能整行消失
        lines.push('**权限**: —');
    }
    if (active) {
        const contextLine = renderContext(await manager.getContextUsage(sessionId));
        if (contextLine)
            lines.push(`**上下文**: ${contextLine}`);
    }
    // 停止入口恒定给：点开时是否在生成已经变了，由 /stop 自己回答
    const referenceable = displaySessionId !== undefined && manager.sessionReferencesAvailable();
    lines.push('', sessionLinkRow(displaySessionId, {
        inspectable: true,
        referenceable,
        pull: true,
        archivable: true,
        compact: true,
    }));
    return lines.join('\n');
}
export function sessionStatusCommand({ manager, logger }) {
    return {
        name: 'status',
        group: '会话',
        description: '查看会话状态',
        menu: { label: '会话状态', order: 0 },
        usage: '### 📖 /status 用法\n\n`/status` 查看当前会话状态\n`/status <id>` 查看指定会话状态',
        handler: async (cmdCtx) => {
            let parsed;
            try {
                parsed = parseArgs((cmdCtx.raw ?? '').trim(), { command: 'status' });
            }
            catch (error) {
                if (!(error instanceof ArgError))
                    throw error;
                return error.message;
            }
            if (parsed.words.length > 1) {
                return `⚠️ 只能看一个会话${usageHint('status')}`;
            }
            let sessionId;
            const targetArg = parsed.words[0];
            if (targetArg !== undefined) {
                // 状态卡读的是会话记录：冷会话先接回，读到的才是它的现场
                const opened = await openTargetSession(manager, targetArg, '读取会话状态');
                if (!opened.ok)
                    return opened.text;
                sessionId = opened.record.sessionId;
            }
            let text;
            try {
                text = await renderStatus(manager, sessionId);
            }
            catch (err) {
                const message = errorMessage(err);
                logger?.warn(`/status 失败: ${message}`);
                text = `⚠️ 读取会话状态失败: ${message}`;
            }
            return text;
        },
    };
}
//# sourceMappingURL=session-status.js.map