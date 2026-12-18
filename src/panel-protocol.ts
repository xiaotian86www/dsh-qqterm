/** 指令面板设置页协议 —— 客户端、宿主路由与平台共享的目录项形状。 */

/** 单个 QQ 指令面板最多能放的命令数（平台限制，服务端截断与设置页勾选共用） */
export const PANEL_MAX_ITEMS = 20;

/** 指令面板设置页的命令目录项（服务端按命令分组聚合排序后下发） */
export interface PanelCommandWire {
  /** 命令主名，不带 `/` */
  name: string;
  description?: string;
  /** 展示分组（分块与 QQ 面板排序共用） */
  group: string;
}
