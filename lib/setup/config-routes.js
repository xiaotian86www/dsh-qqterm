import { updateProfileConfig } from "./persist.js";
import { AccessControlSchema, PanelConfigSchema } from "../config.js";
import { BIND_CONFIG_PATH } from "../bind-protocol.js";
import { errorMessage } from "../errors.js";
import { readJsonBody, sendJson, trusted } from "./route-http.js";
const EDITABLE_CONFIG_KEYS = new Set(['showToolResults', 'access', 'panel', 'sessionFeatureEnabled']);
const EDITABLE_CONFIG_SCHEMAS = {
    showToolResults: (v) => booleanSchema(v, 'showToolResults'),
    access: (v) => AccessControlSchema(v),
    panel: (v) => PanelConfigSchema(v),
    sessionFeatureEnabled: (v) => booleanSchema(v, 'sessionFeatureEnabled'),
};
function booleanSchema(value, name) {
    if (typeof value !== 'boolean')
        throw new TypeError(`${name} 必须是布尔值`);
    return value;
}
/** 配置请求体大小上限：access 只剩一个 openid 字符串，512KB 仅作为反滥用闸门 */
const MAX_CONFIG_BODY_BYTES = 512 * 1024;
export function registerConfigRoute(webServer, logger, options = {}) {
    const route = {
        kind: 'exact',
        path: BIND_CONFIG_PATH,
        handler: (req, res) => handleConfig(req, res, options, logger),
    };
    return webServer.register(route);
}
async function handleConfig(req, res, options, logger) {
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
    let body;
    try {
        body = await readJsonBody(req, MAX_CONFIG_BODY_BYTES);
    }
    catch (err) {
        sendJson(res, 400, { ok: false, error: `invalid request body: ${errorMessage(err)}` });
        return;
    }
    if (typeof body !== 'object' || body === null) {
        sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
        return;
    }
    const submitted = body;
    for (const key of Object.keys(submitted)) {
        if (!EDITABLE_CONFIG_KEYS.has(key)) {
            const reason = key === 'appId' || key === 'appSecret'
                ? '凭据请使用绑定/更换/解绑功能'
                : '不支持的字段';
            sendJson(res, 400, { ok: false, error: `${reason}: ${key}` });
            return;
        }
    }
    let validated = {};
    try {
        validated = Object.fromEntries(Object.entries(submitted).map(([key, value]) => {
            const check = EDITABLE_CONFIG_SCHEMAS[key];
            if (check === undefined)
                throw new TypeError(`不支持的字段: ${key}`);
            return [key, check(value)];
        }));
    }
    catch (err) {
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
            accepted = await options.onSetSessionFeatureEnabled(sessionFeatureEnabled);
        }
        catch (err) {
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
//# sourceMappingURL=config-routes.js.map