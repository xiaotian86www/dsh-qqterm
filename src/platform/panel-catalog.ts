/**
 * 把功能层交出的可见命令函数包成面板快照；功能性现查由功能层完成，这里不碰命令表。
 */
import type { PanelCatalogLike, PanelCommandLike } from './command-panel.ts';

export function commandPanelCatalog(
  visibleCommands: () => readonly PanelCommandLike[],
): PanelCatalogLike {
  return { visible: visibleCommands };
}
