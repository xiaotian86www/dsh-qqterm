/** 平台限制：服务端截断与设置页勾选共用。 */
export const PANEL_MAX_ITEMS = 20;

export interface PanelCommandWire {
  /** 命令主名，不带 `/` */
  name: string;
  description?: string;
  /** 展示分组（分块与 QQ 面板排序共用） */
  group: string;
}
