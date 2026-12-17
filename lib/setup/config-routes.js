import { updateProfileConfig } from "./persist.js";
import { AccessControlSchema, PanelConfigSchema } from "../config.js";
import { BIND_CONFIG_PATH } from "../bind-protocol.js";
import { errorMessage } from "../errors.js";
import { readJsonBody, sendJson, trusted } from "./route-http.js";
const EDITABLE_CONFIG_KEYS = new Set(['showToolResults', 'access', 'panel']);
const EDITABLE_CONFIG_SCHEMAS = {
    showToolResults: (v) => booleanSchema(v, 'showToolResults'),
    access: (v) => AccessControlSchema(v),
    panel: (v) => PanelConfigSchema(v),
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
        sendJson(res, 200, { config: safe, panelCommands: options.panelCommands?.() ?? [] });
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
        sendJson(res, 400, { ok: false, error: err instanceof TypeError ? err.message : String(err) });
        return;
    }
    const persisted = options.onUpdateConfig === undefined
        ? updateProfileConfig(validated, options.profileDir, logger)
        : options.onUpdateConfig(validated);
    if (!persisted) {
        sendJson(res, 500, { ok: false, error: '无法定位 profile 目录或写入失败' });
        return;
    }
    sendJson(res, 200, { ok: true, message: '配置已保存' });
}
//# sourceMappingURL=config-routes.js.map