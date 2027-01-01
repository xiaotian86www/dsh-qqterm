/** 凭据（appId / appSecret）不走这里；只接收设置页可编辑的字段。 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from '../types.ts';
import { updateProfileConfig } from './persist.ts';
import { AccessControlSchema, PanelConfigSchema } from '../config.ts';
import { BIND_CONFIG_PATH } from '../bind-protocol.ts';
import { type PanelCommandWire } from '../panel-protocol.ts';
import { errorMessage } from '../errors.ts';
import { readJsonBody, sendJson, trusted } from './route-http.ts';
import type { WebRoute, WebServerLike } from './bind-routes.ts';

export interface ConfigRoutesOptions {
  /** 装配根解析一次的 profile 目录；不在路由里重新探测 */
  profileDir?: string;
  /** 当前生效配置（apply 时 loader 合并后的值，含默认值填充） */
  currentConfig?: () => Record<string, unknown>;
  onUpdateConfig?: (config: Record<string, unknown>) => boolean;
  /** 请求时现查 */
  panelCommands?: () => PanelCommandWire[];
  /** 会话功能总开关由网关持有，不写入 profile 配置 */
  getSessionFeatureEnabled?: () => boolean;
  onSetSessionFeatureEnabled?: (enabled: boolean) => boolean | Promise<boolean>;
}

const EDITABLE_CONFIG_KEYS = new Set(['showToolResults', 'access', 'panel', 'sessionFeatureEnabled']);

const EDITABLE_CONFIG_SCHEMAS: Record<string, (value: unknown) => unknown> = {
  showToolResults: (v) => booleanSchema(v, 'showToolResults'),
  access: (v) => AccessControlSchema(v as never),
  panel: (v) => PanelConfigSchema(v as never),
  sessionFeatureEnabled: (v) => booleanSchema(v, 'sessionFeatureEnabled'),
};

function booleanSchema(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`${name} 必须是布尔值`);
  return value;
}

/** 配置请求体大小上限：access 只剩一个 openid 字符串，512KB 仅作为反滥用闸门 */
const MAX_CONFIG_BODY_BYTES = 512 * 1024;

export function registerConfigRoute(
  webServer: WebServerLike,
  logger: Logger,
  options: ConfigRoutesOptions = {},
): () => void {
  const route: WebRoute = {
    kind: 'exact',
    path: BIND_CONFIG_PATH,
    handler: (req, res) => handleConfig(req, res, options, logger),
  };
  return webServer.register(route);
}

async function handleConfig(
  req: IncomingMessage,
  res: ServerResponse,
  options: ConfigRoutesOptions,
  logger: Logger,
): Promise<void> {
  if (!trusted(req)) {
    sendJson(res, 403, { error: 'forbidden' });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  if (req.method === 'GET') {
    const current = options.currentConfig?.() ?? {};
    const { appSecret: _s, ...safe } = current;
    const config = options.getSessionFeatureEnabled === undefined
      ? safe
      : { ...safe, sessionFeatureEnabled: options.getSessionFeatureEnabled() };
    sendJson(res, 200, { config, panelCommands: options.panelCommands?.() ?? [] });
    return;
  }
  let body: unknown;
  try {
    body = await readJsonBody(req, MAX_CONFIG_BODY_BYTES);
  } catch (err) {
    sendJson(res, 400, { ok: false, error: `invalid request body: ${errorMessage(err)}` });
    return;
  }
  if (typeof body !== 'object' || body === null) {
    sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
    return;
  }
  const submitted = body as Record<string, unknown>;
  for (const key of Object.keys(submitted)) {
    if (!EDITABLE_CONFIG_KEYS.has(key)) {
      const reason = key === 'appId' || key === 'appSecret'
        ? '凭据请使用绑定/更换/解绑功能'
        : '不支持的字段';
      sendJson(res, 400, { ok: false, error: `${reason}: ${key}` });
      return;
    }
  }
  let validated: Record<string, unknown> = {};
  try {
    validated = Object.fromEntries(Object.entries(submitted).map(([key, value]) => {
      const check = EDITABLE_CONFIG_SCHEMAS[key];
      if (check === undefined) throw new TypeError(`不支持的字段: ${key}`);
      return [key, check(value)];
    }));
  } catch (err) {
    sendJson(res, 400, { ok: false, error: errorMessage(err) });
    return;
  }
  const { sessionFeatureEnabled, ...profileValues } = validated;
  if (sessionFeatureEnabled !== undefined) {
    if (options.onSetSessionFeatureEnabled === undefined) {
      sendJson(res, 500, { ok: false, error: '会话功能尚未就绪' });
      return;
    }
    let accepted = false;
    try {
      accepted = await options.onSetSessionFeatureEnabled(sessionFeatureEnabled as boolean);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: errorMessage(err) });
      return;
    }
    if (!accepted) {
      sendJson(res, 500, { ok: false, error: '会话功能尚未就绪' });
      return;
    }
  }
  if (Object.keys(profileValues).length > 0) {
    const persisted = options.onUpdateConfig === undefined
      ? updateProfileConfig(profileValues, options.profileDir, logger)
      : options.onUpdateConfig(profileValues);
    if (!persisted) {
      sendJson(res, 500, { ok: false, error: '无法定位 profile 目录或写入失败' });
      return;
    }
  }
  sendJson(res, 200, { ok: true, message: '配置已保存' });
}
