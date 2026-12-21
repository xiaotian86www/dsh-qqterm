import { PANEL_MAX_ITEMS } from "../panel-protocol.js";
export const PANEL_REMARK = 'qqterm:commands';
export { PANEL_MAX_ITEMS };
export const PANEL_NAME_MAX = 14;
export const PANEL_DESC_MAX = 30;
export const PANEL_SCOPES = ['c2c'];
const WIDE_RANGES = [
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
function charWidth(ch) {
    const cp = ch.codePointAt(0) ?? 0;
    for (const [start, end] of WIDE_RANGES) {
        if (cp >= start && cp <= end)
            return 2;
    }
    return 1;
}
export function displayWidth(text) {
    let width = 0;
    for (const ch of text)
        width += charWidth(ch);
    return width;
}
/** 超长补 `…`；省略号按 2 宽预留，避免截完仍超限。 */
export function clipPanelText(text, maxWidth) {
    const flat = text.replace(/\s+/g, ' ').trim();
    if (displayWidth(flat) <= maxWidth)
        return flat;
    let out = '';
    let width = 0;
    for (const ch of flat) {
        const w = charWidth(ch);
        if (width + w + 2 > maxWidth)
            break;
        out += ch;
        width += w;
    }
    return `${out.trimEnd()}…`;
}
/** 命令自带的用法括号在输入框里没有意义，先去掉。 */
function shortPanelDesc(text) {
    const short = text
        .replace(/（[^）]*）/g, '')
        .replace(/\([^)]*\)/g, '')
        .trim();
    return clipPanelText(short || text, PANEL_DESC_MAX);
}
/** 组间按首次出现顺序、组内按命令表顺序排列；设置页与 QQ 指令面板共用这个顺序。 */
export function listPanelCommands(catalog) {
    const grouped = new Map();
    for (const cmd of catalog.visible()) {
        const name = typeof cmd.name === 'string' ? cmd.name : cmd.name[0];
        if (!name)
            continue;
        const info = {
            name,
            ...(cmd.description ? { description: cmd.description } : {}),
            group: cmd.group,
        };
        const entries = grouped.get(cmd.group);
        if (entries === undefined)
            grouped.set(cmd.group, [info]);
        else
            entries.push(info);
    }
    return [...grouped.values()].flat();
}
export function buildPanelItems(catalog, shown = []) {
    const shownNames = new Set(shown);
    const items = [];
    for (const info of listPanelCommands(catalog)) {
        if (!shownNames.has(info.name))
            continue;
        items.push({
            type: 'command',
            name: clipPanelText(`/${info.name}`, PANEL_NAME_MAX),
            ...(info.description ? { desc: shortPanelDesc(info.description) } : {}),
        });
        if (items.length >= PANEL_MAX_ITEMS)
            break;
    }
    return items;
}
/** 面板总数上限 20，一页 50 足够取全。 */
async function findManagedPanel(api, scope) {
    const list = await api.get('/v2/panels', { scope, limit: 50 });
    return list.records?.find((record) => record.panel?.remark === PANEL_REMARK)?.panel_id;
}
/** 出错直接抛给调用方，由装配处记 warn。 */
export async function syncCommandPanels(api, catalog, options = {}) {
    const { enabled = true, shown = [], logger } = options;
    const results = [];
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
        const created = await api.post('/v2/panels', {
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
export function formatPanelSummary(results) {
    const label = { c2c: '私聊' };
    if (results.length === 0)
        return '未变更';
    return results
        .map((r) => r.action === 'deleted' ? `${label[r.scope]} 已移除` : `${label[r.scope]} ${r.count} 项`)
        .join(' · ');
}
//# sourceMappingURL=command-panel.js.map