/**
 * 端内绑定协议 —— 宿主路由与客户端绑定页的共享契约
 *
 * 本模块必须保持纯类型 + 纯常量：客户端 tsdown 构建会将其内联进 bundle。
 */

export const BIND_STATE_PATH = '/qqterm/bind';

export const BIND_REFRESH_PATH = '/qqterm/bind/refresh';

export const BIND_MANUAL_PATH = '/qqterm/bind/manual';

export const BIND_UNBIND_PATH = '/qqterm/bind/unbind';

/** 设置面板的配置读写（不属于绑定流程） */
export const BIND_CONFIG_PATH = '/qqterm/config';

/** 线上协议（HTTP 路由序列化形态） */
export type BindStateWire =
  | { phase: 'starting' }
  | { phase: 'waiting'; url: string; qrSvg?: string; issuedAt: number }
  | { phase: 'saving' }
  | { phase: 'failed'; reason: string }
  | { phase: 'bound'; appId: string };
