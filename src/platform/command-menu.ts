/** 平台限制按半角宽度计（汉字算 2）：顶层最多 10 项、名宽 10；子菜单最多 5 项、子项名宽 14。 */
import type { Logger, OpenApiLike } from '../types.ts';
import type { SlashCommand } from '../features/index.ts';

export const MENU_MAX_ITEMS = 10;

export const MENU_MAX_CHILDREN = 5;

/** 点击后把命令填进聊天输入框。 */
export interface MenuButton {
  name: string;
  command: string;
}

export interface MenuSubmenu {
  name: string;
  children: readonly MenuButton[];
}

export type MenuEntry = MenuButton | MenuSubmenu;

function isSubmenu(entry: MenuEntry): entry is MenuSubmenu {
  return 'children' in entry;
}

function primaryName(command: SlashCommand): string {
  return Array.isArray(command.name) ? (command.name[0] ?? '') : command.name;
}

/** QQ 客户端会把 send_message 里的半角空格显示成 `+`，命令与参数之间只能用全角空格。 */
const MENU_ARG_SEPARATOR = '\u3000';

export function menuEntries(commands: readonly SlashCommand[]): MenuEntry[] {
  const entries: Array<{ order: number; entry: MenuEntry }> = [];
  for (const command of commands) {
    const menu = command.menu;
    if (menu === undefined) continue;
    const name = menu.command ?? primaryName(command);
    const entry: MenuEntry = menu.items === undefined
      ? { name: menu.label, command: `/${name}` }
      : {
          name: menu.label,
          children: menu.items.map((item) => ({
            name: item.label,
            command: item.args === undefined ? `/${name}` : `/${name}${MENU_ARG_SEPARATOR}${item.args}`,
          })),
        };
    entries.push({ order: menu.order, entry });
  }
  return entries.sort((a, b) => a.order - b.order).map((item) => item.entry);
}

export interface MenuSyncResult {
  action: 'updated' | 'unchanged';
  count: number;
}

export interface MenuItemPayload {
  type: 'send_message' | 'menu';
  name: string;
  send_message?: string;
  sub_menu_items?: MenuItemPayload[];
  [key: string]: unknown;
}

type RawMenuItem = MenuItemPayload & { [key: string]: unknown };

interface MenuResponse {
  version?: number;
  menu?: { items?: RawMenuItem[] };
}

function toMenuItem(entry: MenuEntry): MenuItemPayload {
  if (isSubmenu(entry)) {
    return {
      type: 'menu',
      name: entry.name,
      sub_menu_items: entry.children.map((child) => toMenuItem(child)),
    };
  }
  return { type: 'send_message', name: entry.name, send_message: entry.command };
}

export function menuItems(commands: readonly SlashCommand[]): MenuItemPayload[] {
  return menuEntries(commands).map(toMenuItem);
}

/** 只比对本插件写入的字段：服务端会补 icon 等，不能要求整项相等。 */
function sameItem(current: RawMenuItem, item: RawMenuItem): boolean {
  if (current.type !== item.type || current.name !== item.name) return false;
  if (item.type !== 'menu') return current.send_message === item.send_message;

  const currentChildren = current.sub_menu_items ?? [];
  const children = item.sub_menu_items ?? [];
  if (currentChildren.length !== children.length) return false;
  return children.every((child, index) => {
    const existing = currentChildren[index];
    return existing !== undefined && sameItem(existing, child);
  });
}

function sameMenu(existing: RawMenuItem[], ours: RawMenuItem[]): boolean {
  if (existing.length !== ours.length) return false;
  return ours.every((item, index) => sameItem(existing[index]!, item));
}

/** 整表覆盖，不保留其它按钮；完全一致时不发 PUT（省配额，也避免无意义覆盖）。 */
export async function syncCommandMenu(
  api: OpenApiLike,
  commands: readonly SlashCommand[],
  logger?: Pick<Logger, 'debug' | 'warn'>,
): Promise<MenuSyncResult> {
  const current = await api.get<MenuResponse>('/v2/menu');
  const existing = current.menu?.items ?? [];

  const ours = menuItems(commands);

  if (sameMenu(existing, ours)) {
    logger?.debug?.(`[qqterm] 自定义菜单已是最新: ${ours.length} 项`);
    return { action: 'unchanged', count: ours.length };
  }

  await api.put('/v2/menu', { menu: { items: ours } });
  logger?.debug?.(`[qqterm] 自定义菜单已更新: ${ours.length} 项`);
  return { action: 'updated', count: ours.length };
}
