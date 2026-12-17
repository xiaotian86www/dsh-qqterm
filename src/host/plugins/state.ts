/**
 * 插件操作状态文件
 *
 * 安装 / 更新会 reconcile profile，可能把 qqterm 自己换掉：命令处理器所在的
 * fiber 被 dispose 后，内存里的结果就没了。因此「这一轮在装什么、结果如何、
 * 往哪回」必须落盘，由新 fiber 的 ready 或下一条命令前的补发读回来。
 *
 * 路径按 profile 隔离（`~/.dsh-qqterm/plugin-ops/<sha1(profileDir)>.json`）：
 * web 与开发 profile 常同时开着，共用一份文件会互相覆盖通知与结果。
 */
import { formatRelativeTime } from '../../features/shared/utils.ts';

import type {
  PluginAction,
  PluginOpNotice,
  PluginOpPhase,
  PluginOpState,
  PluginUpdateCache,
  PluginUpdateCheck,
} from '../../features/commands/plugin-admin.ts';
export type {
  PluginAction,
  PluginOpNotice,
  PluginOpPhase,
  PluginOpState,
  PluginUpdateCache,
  PluginUpdateCheck,
};

/** 校验检查结果：形状不对当作「还没查过」，列表不显示版本箭头 */
export function parsePluginUpdateCache(parsed: unknown): PluginUpdateCache | undefined {
  if (parsed === undefined) return undefined;
  if (parsed === null || typeof parsed !== 'object') return undefined;
  const raw = (parsed as { versions?: unknown }).versions;
  if (typeof raw !== 'object' || raw === null) return undefined;
  const versions: Record<string, string> = {};
  for (const [name, version] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof version === 'string' && version !== '') versions[name] = version;
  }
  const checkedAt = (parsed as { checkedAt?: unknown }).checkedAt;
  return { checkedAt: typeof checkedAt === 'number' ? checkedAt : 0, versions };
}

/** 校验操作状态：形状不对当作没有记录，不让排障信息挡住主流程 */
export function parsePluginOpState(parsed: unknown): PluginOpState | undefined {
  if (parsed === null || typeof parsed !== 'object') return undefined;
  const raw = parsed as Partial<PluginOpState>;
  const action = raw.action;
  if (action !== 'install' && action !== 'update' && action !== 'enable' && action !== 'disable') return undefined;
  if (raw.phase !== undefined && raw.phase !== 'done' && raw.phase !== 'failed') return undefined;
  return {
    ...raw,
    action,
    target: typeof raw.target === 'string' ? raw.target : '',
    phase: raw.phase,
    startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
  };
}

/** 状态的一句话描述（`/status` 用）；无记录时返回 undefined */
export function describePluginOpState(state: PluginOpState | undefined): string | undefined {
  if (state === undefined) return undefined;
  const when = formatRelativeTime(state.startedAt);
  const label = state.action === 'install' ? '安装'
    : state.action === 'update' ? '更新'
    : state.action === 'enable' ? '启用' : '停用';
  if (state.phase === undefined) return `🔄 ${label}中 · ${when}`;
  if (state.phase === 'failed') return `❌ ${label}失败 · ${when}`;
  return `✅ 已${label} · ${when}`;
}
