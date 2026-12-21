import type { PanelCatalogLike, PanelCommandLike } from './command-panel.ts';

export function commandPanelCatalog(
  visibleCommands: () => readonly PanelCommandLike[],
): PanelCatalogLike {
  return { visible: visibleCommands };
}
