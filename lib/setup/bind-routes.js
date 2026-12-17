import { persistCredentialsToProfile, removeCredentialsFromProfile, } from "./persist.js";
import { BIND_CONFIG_PATH, BIND_MANUAL_PATH, BIND_REFRESH_PATH, BIND_STATE_PATH, BIND_UNBIND_PATH } from "../bind-protocol.js";
import { errorMessage } from "../errors.js";
import { readJsonBody, sendJson, trusted } from "./route-http.js";
import { registerConfigRoute } from "./config-routes.js";
// 协议单一来源：根级 bind-protocol.ts（类型 + 路径常量，客户端共用）
export { BIND_CONFIG_PATH, BIND_MANUAL_PATH, BIND_REFRESH_PATH, BIND_STATE_PATH, BIND_UNBIND_PATH };
/** manual 请求体大小上限（appId + appSecret 远小于此值） */
const MAX_MANUAL_BODY_BYTES = 4096;
/**
 * 注册绑定路由（状态查询 / 刷新二维码 / 手动凭据）。
 *
 * @param webServer - ctx.webServer
 * @param service - 绑定状态机；已绑定 fiber 传 null（无扫码流程）
 * @param logger - 日志
 * @param options - 行为注入（bound 态回显、manual 处理）
 * @returns 注销函数（与插件 fiber 生命周期绑定）
 */
export function registerBindRoutes(webServer, service, logger, options = {}) {
    const defaultManual = (credentials) => {
        const persisted = persistCredentialsToProfile(credentials, options.profileDir, logger);
        return persisted ? { persisted: true } : { persisted: false, error: '无法定位 profile 目录或写入失败，请改用环境变量配置' };
    };
    const handleManualSubmit = options.onManualCredentials ?? defaultManual;
    const disposers = [
        webServer.register({
            kind: 'exact',
            path: BIND_STATE_PATH,
            handler: (req, res) => { handleState(req, res, service, options); },
        }),
        webServer.register({
            kind: 'exact',
            path: BIND_REFRESH_PATH,
            handler: (req, res) => { handleRefresh(req, res, service); },
        }),
        webServer.register({
            kind: 'exact',
            path: BIND_MANUAL_PATH,
            handler: (req, res) => handleManual(req, res, handleManualSubmit),
        }),
        webServer.register({
            kind: 'exact',
            path: BIND_UNBIND_PATH,
            handler: (req, res) => handleUnbind(req, res, options, logger),
        }),
        registerConfigRoute(webServer, logger, options),
    ];
    logger.info(`qqterm: 端内绑定页已就绪: ${BIND_STATE_PATH}`);
    return () => { for (const dispose of disposers)
        dispose(); };
}
/**
 * 把绑定路由挂到 webServer 上（服务可选）。
 *
 * webServer 只有 web / Desktop 组合包提供，CLI / headless / SDK profile 没有。
 * 用 ctx.inject 订阅：服务到位时注册，离开或替换时 Cordis 拆掉子 fiber 的
 * effect 自动注销。没有该服务的部署照常扫码，只少端内页面这一条通道。
 */
export function mountBindRoutes(ctx, service, logger, options = {}) {
    ctx.inject(['webServer'], (scoped) => {
        const disposeRoutes = registerBindRoutes(scoped.webServer, service, logger, options);
        scoped
            .effect(() => disposeRoutes, 'qqterm.bind-routes');
    });
}
function handleState(req, res, service, options) {
    if (!trusted(req)) {
        sendJson(res, 403, { error: 'forbidden' });
        return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
    }
    // 已绑定优先（appSecret 不回传，appId 非机密可回显）
    const boundAppId = options.boundAppId?.() ?? null;
    if (boundAppId !== null) {
        sendJson(res, 200, { phase: 'bound', appId: boundAppId });
        return;
    }
    sendJson(res, 200, service === null ? { phase: 'starting' } : service.wireState());
}
function handleRefresh(req, res, service) {
    if (!trusted(req)) {
        sendJson(res, 403, { error: 'forbidden' });
        return;
    }
    if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
    }
    // 丢弃可能的请求体（refresh 无参数）
    req.resume();
    service?.refresh();
    // 新二维码异步生成，统一由状态轮询收敛
    sendJson(res, 200, { phase: 'starting' });
}
/** 校验手动提交的凭据形态（不打印内容）；owner 可选，留空则拒绝所有人 */
function parseCredentials(body) {
    if (typeof body !== 'object' || body === null)
        return null;
    const record = body;
    const appId = typeof record.appId === 'string' ? record.appId.trim() : '';
    const appSecret = typeof record.appSecret === 'string' ? record.appSecret.trim() : '';
    if (appId.length === 0 || appSecret.length === 0)
        return null;
    if (appId.length > 128 || appSecret.length > 256)
        return null;
    const owner = typeof record.owner === 'string' ? record.owner.trim() : '';
    if (owner.length > 256)
        return null;
    return owner === '' ? { appId, appSecret } : { appId, appSecret, userOpenid: owner };
}
async function handleManual(req, res, submit) {
    if (!trusted(req)) {
        sendJson(res, 403, { error: 'forbidden' });
        return;
    }
    if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
    }
    let body;
    try {
        body = await readJsonBody(req, MAX_MANUAL_BODY_BYTES);
    }
    catch (err) {
        sendJson(res, 400, { ok: false, error: `invalid request body: ${errorMessage(err)}` });
        return;
    }
    const credentials = parseCredentials(body);
    if (credentials === null) {
        sendJson(res, 400, { ok: false, error: 'appId 与 appSecret 不能为空' });
        return;
    }
    const result = submit(credentials);
    if (!result.persisted) {
        sendJson(res, 500, { ok: false, error: result.error ?? '保存失败' });
        return;
    }
    // 写入 profile patch 触发 HMR 重载，新 fiber 以新凭据启动网关
    sendJson(res, 200, { ok: true, message: '凭据已保存，插件将自动重载' });
}
/** 解绑：仅已绑定态可执行；移除 profile patch 中的凭据并触发 HMR 重载 */
function handleUnbind(req, res, options, logger) {
    if (!trusted(req)) {
        sendJson(res, 403, { error: 'forbidden' });
        return;
    }
    if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
    }
    req.resume();
    if ((options.boundAppId?.() ?? null) === null) {
        sendJson(res, 409, { ok: false, error: '当前未绑定' });
        return;
    }
    const result = options.onUnbind === undefined
        ? (() => {
            const removed = removeCredentialsFromProfile(options.profileDir, logger);
            if (removed) {
                // 清除进程内的环境变量凭据：凭据可能来自 QQBOT_APPID / QQBOT_SECRET，
                // 不清则重载后的新 fiber 仍从 env 读到凭据，解绑不生效
                delete process.env.QQBOT_APPID;
                delete process.env.QQBOT_SECRET;
            }
            return removed
                ? { persisted: true }
                : { persisted: false, error: '无法定位 profile 目录或写入失败，请手动编辑 cordis.patch.yml' };
        })()
        : options.onUnbind();
    if (!result.persisted) {
        sendJson(res, 500, { ok: false, error: result.error ?? '解绑失败' });
        return;
    }
    // 移除后写入触发 HMR 重载，插件回到未绑定态（绑定流程重新可用）
    sendJson(res, 200, { ok: true, message: '已解绑，插件将重载并重新进入绑定流程' });
}
//# sourceMappingURL=bind-routes.js.map