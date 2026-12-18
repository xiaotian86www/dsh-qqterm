/**
 * 插件命令的渲染
 *
 * 列表、即时结果、ready 补发共用同一套文案：同一次操作不管从哪条路送达，
 * 用户看到的都必须是同一句话。
 */
import type { BundleInfoLike, PluginOpState, PluginUpdateCheck, ReloadState } from './plugin-admin.ts';
import { quoteArg } from './args.ts';
import { actionRow, cleanInline, clip, commandLink } from '../format/inline.ts';
import { formatRelativeTime } from '../format/time.ts';
import { pageLinks, pageSlice } from './paging.ts';

/** 失败原因码 → 一句话（能直说的不摆原始 code） */
const ERROR_REASON: Record<string, string> = {
  'already-installed': '已经安装，更新用 /plugins update',
  'unknown-plugin': '找不到这个包',
  'invalid-spec': '包名或版本无效',
  'ambiguous-install': '无法确定安装了哪个包',
  'not-bundle': '这个包不是 dsh 插件',
  'not-removable': '这个插件不能卸载',
  'stop-profile': 'profile 正在被宿主占用',
  'bundle-in-use': '插件仍在使用中',
  'stale-approval': '构建批准已失效，重新安装一次',
  'incompatible-version': '版本与当前 dsh 不兼容',
  'unsupported-platform': '不支持当前平台',
  'operation-error': '安装命令执行失败',
  'pending-builds': '安装脚本未获批准',
  'not-updatable': '本地安装，不能自动更新',
  timeout: '操作超时，没有返回结果',
  cancelled: '已取消',
};

/** 失败原因：能映射的用固定文案，其余保留宿主诊断（截断一行） */
export function errorReason(code: string | undefined, detail?: string): string {
  const mapped = code === undefined ? undefined : ERROR_REASON[code];
  const text = detail?.trim();
  if (code === 'operation-error' || (mapped === undefined && text !== undefined && text !== '')) {
    return clip(text ?? '安装命令执行失败', 120);
  }
  if (mapped !== undefined) return mapped;
  return text === undefined || text === '' ? '操作失败' : clip(text, 120);
}

/** 已安装的第三方插件（官方 bundle 由宿主自己管，这里不列） */
function thirdParty(bundles: readonly BundleInfoLike[]): BundleInfoLike[] {
  return bundles
    .filter((bundle) => bundle.installed && !bundle.official)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 列表一行：`**名字** · \`版本\``；版本箭头、启停切换入口各占一个位置 */
function bundleLine(bundle: BundleInfoLike, latest: Readonly<Record<string, string>>): string {
  const parts = [`**${cleanInline(bundle.name)}**`];
  const version = bundle.version === undefined || bundle.version === '' ? '' : `\`${cleanInline(bundle.version)}\``;
  // 只有「可自动更新 + 后台查到更新的版本」才值得占用行内空间；没有新版本时不给更新链接
  const next = bundle.update === 'registry' ? latest[bundle.name] : undefined;
  const hasUpdate = next !== undefined && next !== bundle.version;
  // 版本与箭头是一个整体（`1.0.0 → 1.1.0`），中间不插行内分隔符
  if (hasUpdate && next !== undefined) {
    parts.push(version === '' ? `→ \`${cleanInline(next)}\`` : `${version} → \`${cleanInline(next)}\``);
  } else if (version !== '') {
    parts.push(version);
  }
  if (hasUpdate) parts.push(commandLink(`/plugins update ${bundle.name}`, '更新'));
  // 每行一个切换入口：关闭态只由「启用」按钮表达，不再单列状态文字
  // 按钮文字取当前状态，点下去由命令做幂等兜底
  parts.push(bundle.enabled
    ? commandLink(`/plugins disable ${bundle.name}`, '停用')
    : commandLink(`/plugins enable ${bundle.name}`, '启用'));
  return actionRow(...parts);
}

/** 已安装插件列表（按页切片；页码越界时夹到有效范围） */
export function renderPluginList(
  bundles: readonly BundleInfoLike[],
  page: number,
  latest: Readonly<Record<string, string>> = {},
): string {
  const entries = thirdParty(bundles);
  const { page: current, pages, shown } = pageSlice(entries, page);

  const lines: string[] = [`### 🔌 已安装插件（${entries.length} 个）`, ''];
  for (const bundle of shown) lines.push(bundleLine(bundle, latest));

  lines.push('');
  if (pages > 1) lines.push(actionRow(...pageLinks(current, pages, (next) => `/plugins ${next}`)), '');
  lines.push(footerLinks());
  return lines.join('\n');
}

/** 列表页脚：其它子命令都写成同一种可点链接，不单独给某条命令加说明 */
function footerLinks(): string {
  return actionRow(
    commandLink('/plugins install', '安装插件'),
    commandLink('/plugins update', '更新插件'),
    commandLink('/plugins check', '检查更新'),
    commandLink('/plugins reload', '热重载'),
  );
}

/** 手工检查更新的回执：先说查了多少、有几个可更新，再给列表 / 重试入口 */
export function renderPluginCheck(check: PluginUpdateCheck): string {
  const count = Object.keys(check.versions).length;
  const failed = check.failed.length;

  // 没有可查的包：说明为什么没有结果，不冒充「均已是最新」
  if (check.checked === 0) return '✅ 没有可自动更新的插件';

  const parts = [`已检查 ${check.checked} 个插件`];
  if (count > 0) parts.push(`${count} 个可更新`);
  else if (failed === 0) parts.push('均已是最新版本');
  if (failed > 0) parts.push(`${failed} 个查询失败`);

  const lines = [`${failed > 0 ? '⚠️' : '✅'} ${parts.join('，')}`];
  const actions: string[] = [];
  if (count > 0) actions.push(commandLink('/plugins', '查看列表'));
  // 没查通的包结论不完整，给重试入口而不是让用户自己再发一遍
  if (failed > 0) actions.push(commandLink('/plugins check', '重试'));
  if (actions.length > 0) lines.push(actionRow(...actions));
  return lines.join('\n');
}

/** 一次操作的结果文案；还在跑（没有 phase）时返回 undefined */
export function renderPluginResult(state: PluginOpState): string | undefined {
  if (state.phase === undefined) return undefined;
  const label = state.action === 'install' ? '安装'
    : state.action === 'update' ? '更新'
    : state.action === 'enable' ? '启用' : '停用';

  // 构建脚本被拦下不算失败：给出批准后重试的入口，而不是让用户自己拼参数
  if (state.pendingBuilds !== undefined && state.pendingBuilds.length > 0) {
    const names = state.pendingBuilds.join(' · ');
    const allow = `--allow-builds=${state.pendingBuilds.join(',')}`;
    // 目标可能是本地路径：带空格时要加引号，否则点下去只装到第一段
    const target = quoteArg(state.target);
    if (target === undefined) {
      return `⚠️ 安装被构建脚本拦下: ${names}\n用 \`/plugins install ${state.target} ${allow}\` 继续安装`;
    }
    const retry = `/plugins install ${target} ${allow}`;
    return [`⚠️ 安装被构建脚本拦下: ${names}`, commandLink(retry, '继续安装')].join('\n');
  }

  if (state.phase === 'failed') {
    const reason = errorReason(state.code, state.error);
    if (state.action === 'update' && state.rolledBack === true) {
      return `❌ 更新失败: ${reason}\n已回到 ${state.from ?? '原版本'}`;
    }
    return `❌ ${label}失败: ${reason}`;
  }

  if (state.action === 'enable' || state.action === 'disable') {
    const name = cleanInline(state.name ?? state.target);
    if (state.application === 'restart-required') {
      return `✅ 已${label} ${name}\n⚠️ 重启 dsh 后生效`;
    }
    if (state.application === 'overridden') {
      return `⚠️ 已${label} ${name}，profile 里的配置会覆盖它`;
    }
    return `✅ 已${label} ${name}`;
  }

  if (state.action === 'install') {
    const version = state.version === undefined || state.version === '' ? '' : `@${cleanInline(state.version)}`;
    const name = cleanInline(state.name ?? state.target);
    if (state.application === 'restart-required') {
      return `✅ 已安装 ${name}${version}\n⚠️ 重启 dsh 后生效`;
    }
    if (state.application === 'overridden') {
      return `⚠️ 已安装 ${name}${version}，profile 里的配置会覆盖它`;
    }
    return `✅ 已安装 ${name}${version}`;
  }

  if (state.upToDate === true) {
    return `✅ 已是最新版本: ${cleanInline(state.target)}@${cleanInline(state.version ?? '—')}`;
  }
  if (state.from !== undefined && state.to !== undefined && state.from !== '' && state.to !== '') {
    return `✅ 已更新 ${cleanInline(state.target)}: ${cleanInline(state.from)} → ${cleanInline(state.to)}`;
  }
  return `✅ 已更新 ${cleanInline(state.target)}`;
}

/**
 * 热重载结果：一行结论；失败时只加原因，不给下一步建议。
 *
 * 三种结论分别对应「换掉了谁」「什么都没换」「判不出来」，别把它们合成一句话：
 * 用户要靠这个区分「命令跑了但白跑」和「真的有新代码生效」。
 */
export function renderReloadResult(state: ReloadState): string | undefined {
  if (state.phase === 'failed') {
    return state.error === undefined ? '❌ 重载失败' : `❌ 重载失败: ${state.error}`;
  }
  if (state.phase !== 'done') return undefined;
  const applied = describeApplied(state.replaced);
  if (state.restartReason === undefined) return applied;
  return `${applied}\n⚠️ 部分改动需重启 dsh 才生效`;
}

/** 「应用了什么」：区分「有替换」与「没有任何变化」 */
function describeApplied(replaced: string[] | undefined): string {
  if (replaced === undefined) return '✅ 已应用变更';
  if (replaced.length === 0) return '✅ 没有需要应用的变更';
  const names = replaced.slice(0, 3).join(' · ');
  return replaced.length > 3
    ? `✅ 已应用变更: ${names} 等 ${replaced.length} 个`
    : `✅ 已应用变更: ${names}`;
}

/** 上次插件操作的状态行（/status 用）；无记录时返回 undefined */
export function renderPluginOpStatus(state: PluginOpState | undefined): string | undefined {
  if (state === undefined) return undefined;
  const when = formatRelativeTime(state.startedAt);
  const label = state.action === 'install' ? '安装'
    : state.action === 'update' ? '更新'
    : state.action === 'enable' ? '启用' : '停用';
  if (state.phase === undefined) return `🔄 ${label}中 · ${when}`;
  if (state.phase === 'failed') return `❌ ${label}失败 · ${when}`;
  return `✅ 已${label} · ${when}`;
}

/** 上次热重载的状态行（/status 用）；无记录时返回 undefined */
export function renderReloadStatus(state: ReloadState | undefined): string | undefined {
  if (state === undefined) return undefined;
  const when = formatRelativeTime(state.startedAt);
  if (state.phase === undefined) return `🔄 进行中 · ${when}`;
  if (state.phase === 'failed') return `❌ 失败 · ${when}`;
  return state.restartReason === undefined
    ? `✅ 已应用 · ${when}`
    : `⚠️ 已应用，部分改动需重启 · ${when}`;
}
