import type { CommandDeps, SlashCommand } from './types.ts';
import type {
  SchedulePort,
  ScheduleFailureReason,
  ScheduleTargetKind,
  ScheduleTaskInfo,
  ScheduleTaskStatus,
} from '../schedule-port.ts';
import { actionRow, cleanInline, clip, commandLink } from '../format/inline.ts';
import { formatRelativeFutureTime, formatRelativeTime } from '../format/time.ts';
import { ArgError, parseArgs, usageHint } from './args.ts';
import { PAGE_SIZE, pageCount, pageLinks, pageOutOfRange, pageSlice } from './paging.ts';
import { unavailableCommandReply } from './availability.ts';
import { errorMessage } from '../../errors.ts';

const USAGE = [
  '### 📖 /schedule 用法',
  '',
  '`/schedule [页码]` 查看定时任务列表',
  '`/schedule view <id>` 查看定时任务',
  '`/schedule pause <id>` 暂停定时任务',
  '`/schedule resume <id>` 恢复定时任务',
  '`/schedule run <id>` 立即执行定时任务',
  '`/schedule remove <id>` 删除定时任务',
  '`/schedule clear` 清理已结束的定时任务',
].join('\n');

type ScheduleAction = 'pause' | 'resume' | 'run' | 'remove';

const ACTION_FAILURE: Record<ScheduleAction, string> = {
  pause: '暂停定时任务',
  resume: '恢复定时任务',
  run: '立即执行',
  remove: '删除定时任务',
};

const ACTION_DONE: Record<ScheduleAction, (title: string, id: string) => string> = {
  pause: (title, id) => `✅ 已暂停定时任务「${title}」 · \`${id}\``,
  resume: (title, id) => `✅ 已恢复定时任务「${title}」 · \`${id}\``,
  run: (title, id) => `✅ 已提交立即执行「${title}」 · \`${id}\``,
  remove: (title, id) => `✅ 已删除定时任务「${title}」 · \`${id}\``,
};

const STATUS_TEXT: Record<ScheduleTaskStatus, { icon: string; text: string }> = {
  active: { icon: '⏳', text: '待开始' },
  paused: { icon: '⏸️', text: '已暂停' },
  ended: { icon: '✅', text: '已结束' },
};

const TARGET_TEXT: Record<ScheduleTargetKind, string> = {
  session: '已有会话',
  new_once: '首次新建会话',
  new: '每次新建会话',
};

function taskTitle(raw: string): string {
  return cleanInline(raw) || '未命名定时任务';
}

function taskIdText(task: ScheduleTaskInfo): string {
  return cleanInline(task.id) || '—';
}

function statusOf(task: ScheduleTaskInfo): { icon: string; text: string } {
  if (task.status === 'active' && task.executionActive) return { icon: '⚡', text: '执行中' };
  return STATUS_TEXT[task.status] ?? STATUS_TEXT.active;
}

function targetText(task: ScheduleTaskInfo): string {
  return TARGET_TEXT[task.targetKind] ?? TARGET_TEXT.session;
}

function timeText(iso: string | undefined, future: boolean): string {
  if (iso === undefined) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  return future ? formatRelativeFutureTime(ts) : formatRelativeTime(ts);
}

function renderScheduleList(tasks: readonly ScheduleTaskInfo[], page: number): string {
  const total = tasks.length;
  const lines: string[] = [`### ⏰ 定时任务（${total} 个）`, ''];
  if (total === 0) {
    lines.push('还没有定时任务');
    return lines.join('\n');
  }
  const pages = pageCount(total);
  if (page < 1 || page > pages) return pageOutOfRange(page, pages, (next) => `/schedule ${next}`);
  const shown = pageSlice(tasks, page);
  const offset = (shown.page - 1) * PAGE_SIZE;
  for (const [index, task] of shown.shown.entries()) {
    const status = statusOf(task);
    lines.push(
      `${offset + index + 1}. ${taskTitle(task.title)} · ${status.icon} ${status.text} · \`${taskIdText(task)}\` · ${targetText(task)}`,
    );
  }
  const nav = pageLinks(shown.page, shown.pages, (next) => `/schedule ${next}`);
  if (nav.length > 0) lines.push('', actionRow(...nav));
  return lines.join('\n');
}

function renderScheduleDetail(task: ScheduleTaskInfo): string {
  const status = statusOf(task);
  const lines: string[] = [
    '### ⏰ 定时任务',
    '',
    `**标题**: ${taskTitle(task.title)}`,
    `**id**: \`${taskIdText(task)}\``,
    `**状态**: ${status.icon} ${status.text}`,
    `**目标**: ${targetText(task)}`,
  ];
  if (task.status === 'active') {
    lines.push(`**下次执行**: ${timeText(task.scheduledAt, true)}`);
  } else {
    lines.push(`**计划时间**: ${timeText(task.scheduledAt, false)}`);
  }
  if (task.lastDeliveryAt !== undefined) {
    const ts = Date.parse(task.lastDeliveryAt);
    if (Number.isFinite(ts)) lines.push(`**上次投递**: ${formatRelativeTime(ts)}`);
  }
  lines.push('', commandLink('/schedule', '返回列表'));
  return lines.join('\n');
}

function findFailure(reason: 'not-found' | 'ambiguous' | 'too-short' | 'failed'): string {
  if (reason === 'not-found') return '⚠️ 定时任务不存在';
  if (reason === 'ambiguous') return '⚠️ 定时任务 id 不唯一';
  if (reason === 'too-short') return `⚠️ 定时任务 id 位数不足${usageHint('schedule')}`;
  return '⚠️ 读取定时任务失败';
}

function actionFailure(action: ScheduleAction, reason: ScheduleFailureReason): string {
  if (reason === 'not-found') return '⚠️ 定时任务不存在';
  if (reason === 'ambiguous') return '⚠️ 定时任务 id 不唯一';
  if (reason === 'too-short') return `⚠️ 定时任务 id 位数不足${usageHint('schedule')}`;
  const verb = ACTION_FAILURE[action];
  if (reason === 'failed') return `❌ ${verb}失败`;
  const detail = reason === 'conflict'
    ? '任务已变化'
    : reason === 'pending'
      ? '任务已在执行'
      : reason === 'archived'
        ? '目标会话已归档'
        : action === 'resume'
          ? '没有可用的后续时间'
          : '任务参数无效';
  return `⚠️ ${verb}失败: ${detail}`;
}

function clearFailure(reason: ScheduleFailureReason): string {
  if (reason === 'failed') return '❌ 清理已结束的定时任务失败';
  const detail = reason === 'conflict'
    ? '任务已变化'
    : reason === 'invalid'
      ? '任务参数无效'
      : '宿主拒绝了清理请求';
  return `⚠️ 清理已结束的定时任务失败: ${detail}`;
}

type Parsed = { kind: 'list'; page: number } | { kind: 'view'; id: string } | { kind: 'clear' } | { kind: 'action'; action: ScheduleAction; id: string };

function parseSubcommand(words: readonly string[]): Parsed | string {
  if (words.length === 0) return { kind: 'list', page: 1 };
  const first = words[0]!;
  if (/^\d+$/.test(first)) {
    if (words.length > 1) return `⚠️ 页码之后不能再接参数${usageHint('schedule')}`;
    const page = Number(first);
    if (!Number.isSafeInteger(page) || page < 1) return `⚠️ 页码必须是正整数${usageHint('schedule')}`;
    return { kind: 'list', page };
  }
  const sub = first.toLowerCase();
  if (sub === 'clear') {
    if (words.length > 1) return `⚠️ clear 不接受参数${usageHint('schedule')}`;
    return { kind: 'clear' };
  }
  if (sub === 'view') {
    if (words.length < 2) return `⚠️ 缺少定时任务 id${usageHint('schedule')}`;
    if (words.length > 2) return `⚠️ 只能给一个定时任务 id${usageHint('schedule')}`;
    return { kind: 'view', id: words[1]! };
  }
  if (sub === 'pause' || sub === 'resume' || sub === 'run' || sub === 'remove') {
    if (words.length < 2) return `⚠️ 缺少定时任务 id${usageHint('schedule')}`;
    if (words.length > 2) return `⚠️ 只能给一个定时任务 id${usageHint('schedule')}`;
    return { kind: 'action', action: sub, id: words[1]! };
  }
  const typed = cleanInline(first);
  return `⚠️ 未知子命令: ${clip(typed === '' ? '—' : typed, 28)}${usageHint('schedule')}`;
}

async function performAction(
  schedule: SchedulePort,
  action: ScheduleAction,
  task: ScheduleTaskInfo,
): Promise<string> {
  const expectedUpdatedAt = task.updatedAt ?? null;
  const outcome = action === 'pause'
    ? await schedule.setActive(task.id, false, expectedUpdatedAt)
    : action === 'resume'
      ? await schedule.setActive(task.id, true, expectedUpdatedAt)
      : action === 'run'
        ? await schedule.run(task.id)
        : await schedule.remove(task.id, expectedUpdatedAt);
  if (!outcome.ok) return actionFailure(action, outcome.reason);
  return ACTION_DONE[action](taskTitle(task.title), taskIdText(task));
}

export function scheduleCommand(deps: CommandDeps): SlashCommand {
  const { logger } = deps;
  return {
    name: 'schedule',
    group: '会话',
    description: '管理定时任务',
    usage: USAGE,
    available: () => deps.schedule?.() !== undefined,
    handler: async (cmdCtx) => {
      const schedule = deps.schedule?.();
      if (schedule === undefined) return unavailableCommandReply(cmdCtx, 'schedule');

      let parsed: ReturnType<typeof parseArgs>;
      try {
        parsed = parseArgs((cmdCtx.raw ?? '').trim(), { command: 'schedule' });
      } catch (error) {
        if (!(error instanceof ArgError)) throw error;
        return error.message;
      }
      const plan = parseSubcommand(parsed.words);
      if (typeof plan === 'string') return plan;

      if (plan.kind === 'list') {
        let tasks: ScheduleTaskInfo[];
        try {
          tasks = await schedule.list();
        } catch (err) {
          logger?.warn(`/schedule 读取定时任务失败: ${errorMessage(err)}`);
          return '⚠️ 读取定时任务失败';
        }
        return renderScheduleList(tasks, plan.page);
      }

      if (plan.kind === 'view') {
        const found = await schedule.find(plan.id);
        if (!found.ok) return findFailure(found.reason);
        return renderScheduleDetail(found.task);
      }

      if (plan.kind === 'clear') {
        try {
          const outcome = await schedule.clearEnded();
          if (!outcome.ok) return clearFailure(outcome.reason);
          return outcome.deleted === 0
            ? '✅ 没有已结束的定时任务'
            : `✅ 已清理 ${outcome.deleted} 个已结束的定时任务`;
        } catch (err) {
          logger?.warn(`/schedule 清理定时任务失败: ${errorMessage(err)}`);
          return '❌ 清理已结束的定时任务失败';
        }
      }

      const found = await schedule.find(plan.id);
      if (!found.ok) return findFailure(found.reason);
      try {
        return await performAction(schedule, plan.action, found.task);
      } catch (err) {
        logger?.warn(`/schedule 操作定时任务失败: ${errorMessage(err)}`);
        return `❌ ${ACTION_FAILURE[plan.action]}失败`;
      }
    },
  };
}
