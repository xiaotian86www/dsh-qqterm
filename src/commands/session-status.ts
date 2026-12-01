/**
 * 会话状态命令：/status
 *
 * 当前聊天会话的「现场」：会话标题与 id、生成状态、所在工作区、模型（含思考强度）/
 * preset / 权限、上下文占用。
 *
 * 与其它状态类命令的分工：
 *   - `/cost` 只看计费口径（累计 token 与缓存命中率）；
 *   - `/status` 是会话相关的完整状态，想知道「这个会话现在什么样」看它。
 */
import type { CommandDeps, SlashCommand } from './types.ts';
import type { SessionContextUsage, SessionManager, SessionTurnProgress } from '../session/index.ts';
import type { ChatScope } from '../types.ts';
import { getScopePeer, num, sendMarkdownChunked } from '../shared/index.ts';
import { commandLink } from '../shared/inline.ts';
import { sessionTargetLabel, sessionTitleOf } from '../transport/session-source.ts';
import { effortLabel } from '../model/effort-label.ts';
import { presetLabel } from './permission.ts';
import { RUNNING_MARK, WAITING_MARK, sessionActivity } from './sessions.ts';
import { errorMessage } from '../shared/utils.ts';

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
 * `⚡` 与 /sessions 行首标记是同一个符号，值的第一个 token 就是它，后面才是现场：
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
): Promise<string> {
  const status = manager.getStatus(scope, peerId);
  const record = manager.getSessionRecord(scope, peerId);

  const lines: string[] = ['### 📊 会话状态', ''];

  // 会话：标题 + 短 id（标题还没生成时只给 id）
  const running = record?.agent.status === 'running';
  // 后台任务只属于已获取的会话；没有会话时不查，避免把替身 / 宿主残留读成状态
  const jobs = status.active ? manager.liveJobCount(scope, peerId) : 0;
  const activity = sessionActivity(running, jobs);
  if (status.active && status.sessionId) {
    const title = record === undefined ? undefined : sessionTitleOf(record);
    lines.push(`**会话**: ${sessionTargetLabel(status.sessionId, title)}`);

    // 状态：生成中（⚡）与等后台任务（⏳）互斥、生成优先；空闲是默认态。
    // 后台任务数跟在状态值后面，不另起一行，免得先读到「空闲」就以为什么都没跑。
    const progress = activity === 'running' ? manager.getTurnProgress(scope, peerId) : undefined;
    const state = activity === 'running'
      ? renderState(progress)
      : activity === 'waiting'
        ? `${WAITING_MARK} 等待后台任务结束`
        : '空闲';
    const jobsSuffix = jobs === 0
      ? ''
      : activity === 'waiting' ? `（${jobs} 个）` : `（后台任务 ${jobs} 个正在运行）`;
    lines.push(`**状态**: ${state}${jobsSuffix}`);
    if (activity === 'running' && progress) {
      const retry = renderRetry(progress);
      if (retry) lines.push(retry);
    }
  } else {
    // 会话还没建：说「新会话」而不是「未建立」——懒创建是后端省开销的实现，
    // 用户只需要知道当前这段对话是一个新会话（团队意图同行说清）
    lines.push(manager.pendingTeamEnabled() ? '**会话**: 新会话 · 团队模式' : '**会话**: 新会话');
  }

  // 工作树：只有会话日志里有建树记录时才出现；工作区行给的是主仓库，树路径与分支放这里
  const worktree = manager.worktreeOf(scope, peerId);

  // 工作区：会话建在哪个目录（读不到就跳过，不影响其它字段）；分支属于这个目录，
  // 但树会话只显示树的分支，工作区行不再重复主仓库的分支
  const workspace = await manager.chatWorkspaceInfo(scope, peerId).catch(() => undefined);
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
    const team = manager.teamEnabled(scope, peerId);
    if (team !== undefined) lines.push(`**团队**: ${team ? '开' : '关'}`);
  }

  // 模型 / 思考强度 / preset / 权限：没有会话时展示部署默认值（新建会话会用它），
  // 与各命令的「当前」口径一致，不另标默认
  if (status.model) {
    // 思考强度是模型选择的一部分：档位只写短名，用括号跟在模型后
    const effort = await manager.getEffortView(scope, peerId);
    const effortText = effort.current ? `（${effortLabel(effort.current)}）` : '';
    lines.push(`**模型**: ${status.provider}/${status.model}${effortText}`);
  }
  const preset = manager.getEffectivePreset(scope, peerId);
  if (preset) lines.push(`**Preset**: ${preset}`);
  const permission = manager.getPermissionPreset(scope, peerId);
  if (permission) {
    const entry = manager.listPermissionPresets().find((item) => item.id === permission);
    lines.push(`**权限**: ${presetLabel(permission, entry)}`);
  } else {
    // 宿主读不出权限（目录投影缺失等）时也保留字段，不能整行消失
    lines.push('**权限**: —');
  }

  // 上下文只在会话已建立时有意义；消息数与累计 token 不在这里重复
  if (status.active) {
    const contextLine = renderContext(manager.getContextUsage(scope, peerId));
    if (contextLine) lines.push(`**上下文**: ${contextLine}`);
  }

  // 生成中 / 等后台任务都给一个可点击的停止入口：QQ 不能编辑消息，停止要能直接点到
  if (activity === 'running') {
    lines.push('', commandLink('/stop', jobs > 0 ? '停止生成和后台任务' : '停止生成'));
  } else if (activity === 'waiting') {
    lines.push('', commandLink('/stop', '停止后台任务'));
  }

  return lines.join('\n');
}

/** /status — 查看当前会话的完整状态 */
export function sessionStatusCommand({ manager, config, logger }: CommandDeps): SlashCommand {
  return {
    name: 'status',
    scope: 'all',
    description: '查看会话状态',
    handler: async (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);

      let text: string;
      try {
        text = await renderStatus(manager, scope, peerId);
      } catch (err) {
        const message = errorMessage(err);
        logger?.warn(`/status 失败: ${message}`);
        text = `⚠️ 读取会话状态失败: ${message}`;
      }

      // 统一走 markdown 通道：否则 `###` 与 `**` 会成为字面文本
      await sendMarkdownChunked(cmdCtx, text, config.textChunkLimit);
      return { kind: 'noop' as const };
    },
  };
}
