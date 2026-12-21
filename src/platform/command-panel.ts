/** 平台限制按显示宽度计（汉字算 2）：面板为机器人级配置，name 宽 14、desc 宽 30。 */
import type { Logger, OpenApiLike } from '../types.ts';
import { PANEL_MAX_ITEMS, type PanelCommandWire } from '../panel-protocol.ts';

export const PANEL_REMARK = 'qqterm:commands';

export { PANEL_MAX_ITEMS };

export const PANEL_NAME_MAX = 14;

export const PANEL_DESC_MAX = 30;

export const PANEL_SCOPES = ['c2c'] as const;

export type PanelScope = (typeof PANEL_SCOPES)[number];

export interface PanelCommandLike {
  readonly name: string | readonly string[];
  readonly description?: string;
  readonly group: string;
  readonly available?: () => boolean;
}

export interface PanelCatalogLike {
  /** 当前可见命令：可用性现查，不能在构造期缓存；顺序就是命令表顺序 */
  visible(): readonly PanelCommandLike[];
}

const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f],
  [0x2e80, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1faff],
  [0x20000, 0x2fffd],
];

/** 点击后把 name 填进聊天输入框。 */
export interface PanelItem {
  type: 'command';
  name: string;
  desc?: string;
}

export interface PanelSyncResult {
  scope: PanelScope;
  action: 'created' | 'updated' | 'deleted';
  panelId: string;
  count: number;
}

interface PanelRecord {
  panel_id: string;
  panel?: { remark?: string };
}

interface PanelListResponse {
  records?: PanelRecord[];
}

function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  for (const [start, end] of WIDE_RANGES) {
    if (cp >= start && cp <= end) return 2;
  }
  return 1;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += charWidth(ch);
  return width;
}

/** 超长补 `…`；省略号按 2 宽预留，避免截完仍超限。 */
export function clipPanelText(text: string, maxWidth: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (displayWidth(flat) <= maxWidth) return flat;

  let out = '';
  let width = 0;
  for (const ch of flat) {
    const w = charWidth(ch);
    if (width + w + 2 > maxWidth) break;
    out += ch;
    width += w;
  }
  return `${out.trimEnd()}…`;
}

/** 命令自带的用法括号在输入框里没有意义，先去掉。 */
function shortPanelDesc(text: string): string {
  const short = text
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .trim();
  return clipPanelText(short || text, PANEL_DESC_MAX);
}

/** 组间按首次出现顺序、组内按命令表顺序排列；设置页与 QQ 指令面板共用这个顺序。 */
export function listPanelCommands(catalog: PanelCatalogLike): PanelCommandWire[] {
  const grouped = new Map<string, PanelCommandWire[]>();
  for (const cmd of catalog.visible()) {
    const name = typeof cmd.name === 'string' ? cmd.name : cmd.name[0];
    if (!name) continue;
    const info: PanelCommandWire = {
      name,
      ...(cmd.description ? { description: cmd.description } : {}),
      group: cmd.group,
    };
    const entries = grouped.get(cmd.group);
    if (entries === undefined) grouped.set(cmd.group, [info]);
    else entries.push(info);
  }

  return [...grouped.values()].flat();
}

export function buildPanelItems(
  catalog: PanelCatalogLike,
  shown: readonly string[] = [],
): PanelItem[] {
  const shownNames = new Set(shown);
  const items: PanelItem[] = [];
  for (const info of listPanelCommands(catalog)) {
    if (!shownNames.has(info.name)) continue;
    items.push({
      type: 'command',
      name: clipPanelText(`/${info.name}`, PANEL_NAME_MAX),
      ...(info.description ? { desc: shortPanelDesc(info.description) } : {}),
    });
    if (items.length >= PANEL_MAX_ITEMS) break;
  }
  return items;
}

/** 面板总数上限 20，一页 50 足够取全。 */
async function findManagedPanel(api: OpenApiLike, scope: PanelScope): Promise<string | undefined> {
  const list = await api.get<PanelListResponse>('/v2/panels', { scope, limit: 50 });
  return list.records?.find((record) => record.panel?.remark === PANEL_REMARK)?.panel_id;
}

export interface PanelSyncOptions {
  /** 总开关：false 时移除本插件创建的面板 */
  enabled?: boolean;
  /** 展示的命令主名；[] = 不展示 */
  shown?: readonly string[];
  logger?: Pick<Logger, 'debug' | 'warn'>;
}

/** 出错直接抛给调用方，由装配处记 warn。 */
export async function syncCommandPanels(
  api: OpenApiLike,
  catalog: PanelCatalogLike,
  options: PanelSyncOptions = {},
): Promise<PanelSyncResult[]> {
  const { enabled = true, shown = [], logger } = options;
  const results: PanelSyncResult[] = [];

  for (const scope of PANEL_SCOPES) {
    const items = enabled ? buildPanelItems(catalog, shown) : [];
    const existing = await findManagedPanel(api, scope);

    if (items.length === 0) {
      if (existing !== undefined) {
        await api.delete(`/v2/panels/${existing}`);
        results.push({ scope, action: 'deleted', panelId: existing, count: 0 });
        logger?.debug?.(`[qqterm] 指令面板已移除: ${scope} ${existing}`);
      }
      continue;
    }

    const panel = { items, remark: PANEL_REMARK };

    if (existing !== undefined) {
      await api.put(`/v2/panels/${existing}`, { panel });
      results.push({ scope, action: 'updated', panelId: existing, count: items.length });
      logger?.debug?.(`[qqterm] 指令面板已更新: ${scope} ${existing} (${items.length} 项)`);
      continue;
    }

    const created = await api.post<{ panel_id?: string }>('/v2/panels', {
      scope,
      target_type: 'all',
      panel,
    });
    const panelId = created?.panel_id ?? '';
    results.push({ scope, action: 'created', panelId, count: items.length });
    logger?.debug?.(`[qqterm] 指令面板已创建: ${scope} ${panelId} (${items.length} 项)`);
  }

  return results;
}

export function formatPanelSummary(results: readonly PanelSyncResult[]): string {
  const label: Record<PanelScope, string> = { c2c: '私聊' };
  if (results.length === 0) return '未变更';
  return results
    .map((r) => r.action === 'deleted' ? `${label[r.scope]} 已移除` : `${label[r.scope]} ${r.count} 项`)
    .join(' · ');
}
