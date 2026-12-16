/** 顶层菜单最多 10 项 */
export const MENU_MAX_ITEMS = 10;
/** 一个折叠项最多 5 个子菜单 */
export const MENU_MAX_CHILDREN = 5;
function isSubmenu(entry) {
    return 'children' in entry;
}
function primaryName(command) {
    return Array.isArray(command.name) ? (command.name[0] ?? '') : command.name;
}
/** 功能层命令目录 → 菜单入口：只取声明了 menu 的命令，按声明的 order 排序 */
export function menuEntries(commands) {
    const entries = [];
    for (const command of commands) {
        const menu = command.menu;
        if (menu === undefined)
            continue;
        const name = menu.command ?? primaryName(command);
        const entry = menu.items === undefined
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
function toMenuItem(entry) {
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
export function menuItems(commands) {
    return menuEntries(commands).map(toMenuItem);
}
/** 比较一个菜单项：本插件写的字段一致即视为等价（服务端会补 icon 等） */
function sameItem(current, item) {
    if (current.type !== item.type || current.name !== item.name)
        return false;
    if (item.type !== 'menu')
        return current.send_message === item.send_message;
    const currentChildren = current.sub_menu_items ?? [];
    const children = item.sub_menu_items ?? [];
    if (currentChildren.length !== children.length)
        return false;
    return children.every((child, index) => {
        const existing = currentChildren[index];
        return existing !== undefined && sameItem(existing, child);
    });
}
/** 按字段判断两个菜单是否等价 */
function sameMenu(existing, ours) {
    if (existing.length !== ours.length)
        return false;
    return ours.every((item, index) => sameItem(existing[index], item));
}
/**
 * 把命令目录里的菜单入口同步进全局菜单
 *
 * 整表覆盖：菜单是插件加载时就能确定的静态内容，不需要命令触发，也不保留
 * 其它按钮。完全一致时不发 PUT（省配额，也避免无意义覆盖）。
 */
export async function syncCommandMenu(api, commands, logger) {
    const current = await api.get('/v2/menu');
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
//# sourceMappingURL=command-menu.js.map