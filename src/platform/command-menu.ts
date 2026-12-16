/**
 * 自定义菜单同步 — 单聊窗口底部的固定入口（`/v2/menu`）
 *
 * 菜单由功能层命令声明的 menu 元数据生成：命令目录是唯一来源，这里只按平台限制
 * 映射成菜单协议并整表覆盖同步。菜单是机器人级全局配置，仅 C2C 生效；不做按会话
 * 变化的动态文案，只写静态动作。
 *
 * 平台限制：顶层最多 10 项，按钮名最多 10 字符（一个汉字算 2）；子菜单最多
 * 5 项，子项名最多 14 字符。
 */
import type { Logger, OpenApiLike } from '../types.ts';
import type { SlashCommand } from '../features/commands/types.ts';

/** 顶层菜单最多 10 项 */
export const MENU_MAX_ITEMS = 10;

/** 一个折叠项最多 5 个子菜单 */
export const MENU_MAX_CHILDREN = 5;

/** 一个菜单按钮：点击后把命令填进聊天输入框 */
export interface MenuButton {
  /** 按钮文案（顶层 ≤10 字符、子菜单 ≤14 字符，一个汉字算 2） */
  name: string;
  /** 点击后填入输入框的命令 */
  command: string;
}

/** 一个含子菜单的折叠项（`type=menu`，只有一层） */
export interface MenuSubmenu {
  /** 折叠项文案（≤10 字符） */
  name: string;
  /** 子菜单项（1–5 个） */
  children: readonly MenuButton[];
}

export type MenuEntry = MenuButton | MenuSubmenu;

function isSubmenu(entry: MenuEntry): entry is MenuSubmenu {
  return 'children' in entry;
}

function primaryName(command: SlashCommand): string {
  return Array.isArray(command.name) ? (command.name[0] ?? '') : command.name;
}

/** 功能层命令目录 → 菜单入口：只取声明了 menu 的命令，按声明的 order 排序 */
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
            command: item.args === undefined ? `/${name}` : `/${name} ${item.args}`,
          })),
        };
    entries.push({ order: menu.order, entry });
  }
  return entries.sort((a, b) => a.order - b.order).map((item) => item.entry);
}

export interface MenuSyncResult {
  action: 'updated' | 'unchanged';
  /** 同步后菜单里的顶层项数 */
  count: number;
}

/** `PUT /v2/menu` 里的一项（折叠项带 `sub_menu_items`） */
export interface MenuItemPayload {
  type: 'send_message' | 'menu';
  name: string;
  send_message?: string;
  sub_menu_items?: MenuItemPayload[];
  /** 服务端补的字段（icon 等） */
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

/** 本插件要写入的菜单项（测试直接比对这份结构） */
export function menuItems(commands: readonly SlashCommand[]): MenuItemPayload[] {
  return menuEntries(commands).map(toMenuItem);
}

/** 比较一个菜单项：本插件写的字段一致即视为等价（服务端会补 icon 等） */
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

/** 按字段判断两个菜单是否等价 */
function sameMenu(existing: RawMenuItem[], ours: RawMenuItem[]): boolean {
  if (existing.length !== ours.length) return false;
  return ours.every((item, index) => sameItem(existing[index]!, item));
}

/**
 * 把命令目录里的菜单入口同步进全局菜单
 *
 * 整表覆盖：菜单是插件加载时就能确定的静态内容，不需要命令触发，也不保留
 * 其它按钮。完全一致时不发 PUT（省配额，也避免无意义覆盖）。
 */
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
