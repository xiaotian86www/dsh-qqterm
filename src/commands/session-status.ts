/**
 * 会话状态命令：/status
 *
 * 当前聊天会话的「现场」：会话标题与 id、生成状态、所在工作区、模型（含思考强度）/
 * preset / 权限、上下文占用。
 *
 * 带 id 时先按 /sessions 的同一份清单找目标；只在列表里、QQ 还没获取的会话
 * 先按 /pull、/to 那条路接回来（不切当前会话），再看它的现场。已归档的不接。
 *
 * 与其它状态类命令的分工：
 *   - `/cost` 只看计费口径（累计 token 与缓存命中率）；
 *   - `/status` 是会话相关的完整状态，想知道「这个会话现在什么样」看它。
 */
import type { CommandDeps, SlashCommand } from './types.ts';
import type { SessionContextUsage, SessionManager, SessionTurnProgress } from '../session/index.ts';
import type { ChatScope } from '../types.ts';
import { getScopePeer, num, replyTargetOf, sendMarkdownChunked } from '../shared/index.ts';
import {
  sessionDiffLink,
  sessionLinkRow,
  sessionReferenceLink,
  sessionReplyLink,
  sessionStatusLink,
  sessionStopLink,
  sessionTargetLabel,
  sessionTitleOf,
} from '../transport/session-source.ts';
import { effortLabel } from '../model/effort-label.ts';
import { presetLabel } from './permission.ts';
import {
  openNamedSession,
  resolveNamedSession,
  RUNNING_MARK,
  WAITING_MARK,
  sessionActivity,
} from './sessions.ts';
import { ArgError, parseArgs } from './args.ts';
import { errorMessage } from '../shared/utils.ts';
import { commandLink } from '../shared/inline.ts';

/** 上下文占用：占用 / 窗口 / 剩余（窗口没上报时只给占用量） */
function renderContext(ctx: SessionContextUsage): string | undefined {
  const { used, window } = ctx;
  if (used !== undefined && window !== undefined && window > 0) {
    const pct = ((used / window) * 100).toFixed(1);
    return `${num(used)} / ${num(window)}（${pct}%，剩 ${num(Math.max(0, window - used))}）`;
  }
  if (used !== undefined) return `${num(used)}（窗口未上报）`;
  if (window !== undefined) return `窗口 ${num(window)}（还没有请求）`;
  return undefined;
}

/** 时长（轮次 / 阶段耗时）：60s 内给秒，1h 内给分秒，再长给时分 */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return minutes === 0 ? `${hours}h` : `${hours}h${minutes}m`;
}

/**
 * 生成状态：先给步数与累计时长（看出跑了多久、是否在动），最后说现在在做什么；
 * 「生成中」与「正在 read」是同一件事，不重复写。
 *
 * `⚡` 与 /sessions「状态」入口上的标记是同一个符号，值的第一个 token 就是它，后面才是现场：
 * 同一个状态不因入口不同长出两种长相。
 */
function renderState(progress: SessionTurnProgress | undefined): string {
  if (!progress) return `${RUNNING_MARK} 生成中`;
  const parts: string[] = [];
  if (progress.step !== undefined) parts.push(`第 ${progress.step} 步`);
  // elapsedMs 是本轮从 turn/start 起的累计时间；标「共」避免被读成当前这一步的耗时
  parts.push(`共 ${formatDuration(progress.elapsedMs)}`);
  parts.push(progress.waiting === 'tool'
    ? (progress.toolName ? `正在 \`${progress.toolName}\`` : '正在执行工具')
    : '等待模型响应');
  parts[0] = `${RUNNING_MARK} ${parts[0]}`;
  return parts.join(' · ');
}

/** 重试退避单独一行：它和「在等什么」不是同一件事，混进状态会看不清还要等多久 */
function renderRetry(progress: SessionTurnProgress): string | undefined {
  if (!progress.retry) return undefined;
  const remaining = progress.retry.since + progress.retry.delayMs - Date.now();
  return `**重试**: 第 ${progress.retry.attempt} 次 · ${remaining > 0 ? `${formatDuration(remaining)} 后重发` : '正在重发'}`;
}

/** 渲染会话状态正文（handler 只负责兜错与发送） */
async function renderStatus(
  manager: SessionManager,
  scope: ChatScope,
  peerId: string,
  sessionId?: string,
): Promise<string> {
  const status = manager.getStatus(scope, peerId, sessionId);
  const record = manager.getSessionRecord(scope, peerId, sessionId);

  const lines: string[] = ['### 📊 会话状态', ''];

  // 会话：标题 + 短 id（标题还没生成时只给 id）
  const running = record?.agent.status === 'running';
  // 后台任务只属于已获取的会话；没有会话时不查，避免把替身 / 宿主残留读成状态
  const jobs = status.active ? manager.liveJobCount(scope, peerId, sessionId) : 0;
  const activity = sessionActivity(running, jobs);
  const displaySessionId = record?.sessionId ?? status.sessionId;
  if (status.active && displaySessionId) {
    const title = record === undefined ? undefined : sessionTitleOf(record);
    lines.push(`**会话**: ${sessionTargetLabel(displaySessionId, title)}`);

    // 状态：生成中（⚡）与等后台任务（⏳）互斥、生成优先；空闲是默认态。
    // 后台任务数并进状态值，不另起一行，免得先读到「空闲」就以为什么都没跑；
    // 等待时直接写「等待 N 个后台任务结束」，生成中才把任务数放括号里当补充。
    const progress = activity === 'running'
      ? manager.getTurnProgress(scope, peerId, sessionId)
      : undefined;
    const state = activity === 'running'
      ? renderState(progress)
      : activity === 'waiting'
        ? `${WAITING_MARK} 等待 ${jobs} 个后台任务结束`
        : '空闲';
    const jobsSuffix = activity === 'running' && jobs > 0
      ? `（后台任务 ${jobs} 个正在运行）`
      : '';
    lines.push(`**状态**: ${state}${jobsSuffix}`);
    if (activity === 'running' && progress) {
      const retry = renderRetry(progress);
      if (retry) lines.push(retry);
    }
  } else {
    // 会话还没建：说「新会话」而不是「未建立」——懒创建是后端省开销的实现，
    // 用户只需要知道当前这段对话是一个新会话（工作树 / 团队开关同行说清）
    const pending = [
      ...(manager.pendingWorktreeEnabled() ? ['工作树'] : []),
      ...(manager.pendingTeamEnabled() ? ['团队模式'] : []),
    ];
    lines.push(pending.length === 0 ? '**会话**: 新会话' : `**会话**: 新会话 · ${pending.join(' · ')}`);
  }

  // 工作树：只有会话日志里有建树记录时才出现；工作区行给的是主仓库，树路径与分支放这里
  const worktree = manager.worktreeOf(scope, peerId, sessionId);

  // 工作区：会话建在哪个目录（读不到就跳过，不影响其它字段）；分支属于这个目录，
  // 但树会话只显示树的分支，工作区行不再重复主仓库的分支
  const workspace = await manager.chatWorkspaceInfo(scope, peerId, sessionId).catch(() => undefined);
  if (workspace) {
    const missing = workspace.missing ? ' ⚠️ 目录已不存在' : '';
    // 没有工作区名（没有 registry）时只给路径，不拿末段目录名冒充
    const prefix = workspace.title === '' ? '' : `${workspace.title} · `;
    const branch = workspace.branch === undefined || worktree !== undefined
      ? ''
      : ` (\`${workspace.branch}\`)`;
    lines.push(`**工作区**: ${prefix}\`${workspace.path}\`${branch}${missing}`);
  }

  if (worktree) {
    lines.push(`**工作树**: \`${worktree.path}\` (\`${worktree.branch}\`)`);
  }

  // 团队模式：读会话日志投影；宿主没装团队包时整行不出现（能力面缩小，不解释）
  if (status.active) {
    const team = manager.teamEnabled(scope, peerId, sessionId);
    if (team !== undefined) lines.push(`**团队**: ${team ? '开' : '关'}`);
  }

  // 模型 / 思考强度 / preset / 权限：没有会话时展示部署默认值（新建会话会用它），
  // 与各命令的「当前」口径一致，不另标默认
  if (status.model) {
    // 思考强度是模型选择的一部分：档位只写短名，用括号跟在模型后
    const effort = await manager.getEffortView(scope, peerId, sessionId);
    const effortText = effort.current ? `（${effortLabel(effort.current)}）` : '';
    lines.push(`**模型**: ${status.provider}/${status.model}${effortText}`);
  }
  const preset = manager.getEffectivePreset(scope, peerId, sessionId);
  if (preset) lines.push(`**Preset**: ${preset}`);
  const permission = manager.getPermissionPreset(scope, peerId, sessionId);
  if (permission) {
    const entry = manager.listPermissionPresets().find((item) => item.id === permission);
    lines.push(`**权限**: ${presetLabel(permission, entry)}`);
  } else {
    // 宿主读不出权限（目录投影缺失等）时也保留字段，不能整行消失
    lines.push('**权限**: —');
  }

  // 上下文只在会话已建立时有意义；消息数与累计 token 不在这里重复
  if (status.active) {
    const contextLine = renderContext(manager.getContextUsage(scope, peerId, sessionId));
    if (contextLine) lines.push(`**上下文**: ${contextLine}`);
  }

  // 底部动作行：「回复」「状态」与「停止」入口始终在——看状态往往连着看好几次，
  // 点一下就能重看同一张卡；停止不按此刻是否在生成决定（QQ 不能编辑消息，点开时那个
  // 结论早就过期了），写「停止」：/stop 停的就是这个会话的前后台，不按当前在跑什么改说法。
  // 链接都带会话 id：这张卡是哪个会话的现场，点开就还回到那个会话，之后指针换了
  // 也不受影响。引用入口不按是否为当前会话区分：能在别的会话里引用它，就给它这个入口。
  if (sessionId === undefined || manager.isCurrentSession(sessionId)) {
    const statusLink = displaySessionId === undefined
      ? commandLink('/status', '状态')
      : sessionStatusLink(displaySessionId);
    const links: string[] = [];
    if (displaySessionId !== undefined) links.push(sessionReplyLink(displaySessionId));
    if (displaySessionId !== undefined && manager.sessionReferencesAvailable()) {
      links.push(sessionReferenceLink(displaySessionId));
    }
    links.push(statusLink);
    if (displaySessionId !== undefined) links.push(sessionDiffLink(displaySessionId));
    if (displaySessionId !== undefined) links.push(sessionStopLink(displaySessionId));
    lines.push('', links.join(' · '));
  } else {
    // 看的是别的会话：给回它、重看状态、切过去与停它的入口
    lines.push('', sessionLinkRow(
      sessionId,
      false,
      true,
      manager.sessionReferencesAvailable(),
    ));
  }

  return lines.join('\n');
}

/** /status — 查看当前或指定会话的完整状态 */
export function sessionStatusCommand({ manager, logger }: CommandDeps): SlashCommand {
  return {
    name: 'status',
    scope: 'all',
    description: '查看会话状态',
    usage: '### 📖 /status 用法\n\n`/status` 查看当前会话状态\n`/status <id>` 查看指定会话状态',
    handler: async (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);

      let parsed: ReturnType<typeof parseArgs>;
      try {
        parsed = parseArgs((cmdCtx.command?.raw ?? '').trim(), { command: 'status' });
      } catch (error) {
        if (!(error instanceof ArgError)) throw error;
        await sendMarkdownChunked(error.message);
        return { kind: 'noop' as const };
      }
      if (parsed.words.length > 1) {
        await sendMarkdownChunked('⚠️ 只能看一个会话 · 用法: /help status');
        return { kind: 'noop' as const };
      }

      // 目标按 /sessions 的同一份清单解析：列表里看得到的会话都能看状态，不只已获取的那些
      let sessionId: string | undefined;
      const targetArg = parsed.words[0];
      if (targetArg !== undefined) {
        const target = await resolveNamedSession(manager, scope, peerId, targetArg, logger);
        if (!target.ok) {
          await sendMarkdownChunked(`⚠️ ${target.text}`);
          return { kind: 'noop' as const };
        }
        // 状态卡读的是记录的现场：冷会话先接回来（不切指针），否则只能拿部署默认值冒充它
        const opened = await openNamedSession(
          manager,
          scope,
          peerId,
          cmdCtx.message.senderId ?? peerId,
          replyTargetOf(cmdCtx, peerId),
          target.entry,
          '读取会话状态',
          logger,
        );
        if (!opened.ok) {
          await sendMarkdownChunked(opened.text);
          return { kind: 'noop' as const };
        }
        sessionId = target.entry.id;
      }

      let text: string;
      try {
        text = await renderStatus(manager, scope, peerId, sessionId);
      } catch (err) {
        const message = errorMessage(err);
        logger?.warn(`/status 失败: ${message}`);
        text = `⚠️ 读取会话状态失败: ${message}`;
      }

      // 统一走 markdown 通道：否则 `###` 与 `**` 会成为字面文本
      await sendMarkdownChunked(text);
      return { kind: 'noop' as const };
    },
  };
}
