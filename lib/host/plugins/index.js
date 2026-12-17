import { entryReplaced, entryUids } from "../entries.js";
import { errorText } from "../../errors.js";
import { outsideHmrTransaction } from "../lifecycle.js";
import { pickLatestVersion, renderPluginResult } from "../../features/commands/plugin-format.js";
import { createDeferredNotice, NOTICE_STALE_MS } from "./shared.js";
export { startUpdateCheck } from "./updater.js";
/** 本插件在组合里的 entry id（与 bundle patch 的 entry id 一致） */
const ENTRY_ID = 'qqterm';
/** 回执之后再开工：给被动回复留出送达时间 */
const OP_DELAY_MS = 200;
/** 带原因码的拒绝：宿主的 listVersions 用返回值表达，这里统一成异常便于收口 */
class PluginRefusal extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
/** 安装结果 → 状态字段 */
function installOutcome(result) {
    if (result.pendingBuilds !== undefined && result.pendingBuilds.length > 0) {
        return { phase: 'failed', code: 'pending-builds', pendingBuilds: [...result.pendingBuilds] };
    }
    if (result.application === 'failed') {
        return { phase: 'failed', code: result.error?.code, error: result.error?.diagnostic };
    }
    if (result.application === 'cancelled')
        return { phase: 'failed', code: 'cancelled' };
    return {
        phase: 'done',
        application: result.application,
        version: result.version,
        ...(result.bundle === undefined ? {} : { name: result.bundle }),
    };
}
/** 启用 / 停用结果 → 状态字段（没有版本、也没有构建批准，只看 application） */
function enablementOutcome(result) {
    if (result.application === 'failed') {
        return { phase: 'failed', code: result.error?.code, error: result.error?.diagnostic };
    }
    if (result.application === 'cancelled')
        return { phase: 'failed', code: 'cancelled' };
    return { phase: 'done', application: result.application };
}
/** 更新结果 → 状态字段 */
function updateOutcome(outcome) {
    if (outcome.kind === 'up-to-date') {
        return { phase: 'done', upToDate: true, version: outcome.version };
    }
    const { from, to, result, restore } = outcome.value;
    const rolledBack = restore?.application === 'applied';
    if (result.application === 'failed') {
        return { phase: 'failed', from, to, code: result.error?.code, error: result.error?.diagnostic, rolledBack };
    }
    if (result.application === 'cancelled') {
        return { phase: 'failed', from, to, code: 'cancelled', rolledBack };
    }
    return { phase: 'done', from, to, application: result.application, version: to };
}
export function createPluginInstaller(ctx, logger) {
    let built;
    const requireBuilt = () => {
        if (built === undefined)
            throw new Error('插件管理尚未 wire');
        return built;
    };
    return {
        wire(options) {
            if (built !== undefined)
                throw new Error('插件管理已 wire');
            built = buildPluginInstaller(ctx, logger, options);
        },
        list: () => requireBuilt().list(),
        find: (name) => requireBuilt().find(name),
        pending: () => requireBuilt().pending(),
        run: (request) => requireBuilt().run(request),
        announce: () => requireBuilt().announce(),
        state: () => requireBuilt().state(),
        updates: () => requireBuilt().updates(),
        checkUpdates: () => requireBuilt().checkUpdates(),
    };
}
function buildPluginInstaller(ctx, logger, options) {
    const services = ctx;
    // 软依赖使用点现查：组合包注册服务可能晚于插件创建
    const managerOf = () => services.get?.('pluginManager');
    const loaderOf = () => services.get?.('loader');
    const notify = options.notify;
    const store = options.store;
    /**
     * 后台等结果：reconcile 在 install 返回前完成，新 fiber 的 ready 常早于落盘，
     * 所以看到「还在跑」不能直接放弃。只等自己这一轮（startedAt 变了就让位）。
     */
    const deferred = createDeferredNotice({
        read: () => store.readPluginOp(),
        write: (state) => store.writePluginOp(state),
        expire: (state) => ({ ...state, phase: 'failed', code: 'timeout' }),
        render: renderPluginResult,
        notify,
        warnLabel: '插件操作结果通知失败',
        logger,
    });
    /** 解析更新目标：没给版本时问 registry，选一个可升级的版本 */
    const resolveUpdate = async (request) => {
        const manager = managerOf();
        if (manager === undefined)
            throw new PluginRefusal('operation-error', '当前 profile 没有插件管理能力');
        let version = request.version;
        if (version === undefined) {
            const list = await manager.listVersions(request.target);
            if (list.status === 'refused')
                throw new PluginRefusal(list.problem, list.reason);
            const picked = pickLatestVersion(list.versions);
            if (picked === undefined)
                return { kind: 'up-to-date', version: list.installed };
            version = picked.version;
        }
        return { kind: 'result', value: await manager.updateBundle(request.target, version) };
    };
    /** 装到新版本后把该包从「可更新」缓存里划掉，等下一轮检查重新判断 */
    const forgetUpdate = (name) => {
        const cache = store.readUpdateCache();
        if (cache === undefined || cache.versions[name] === undefined)
            return;
        const versions = { ...cache.versions };
        delete versions[name];
        store.writeUpdateCache({ checkedAt: cache.checkedAt, versions });
    };
    /** 真正干活：先落状态，再决定由谁补发结果 */
    const execute = async (request, startedAt, before, loader) => {
        const manager = managerOf();
        if (manager === undefined) {
            const failed = {
                startedAt,
                action: request.action,
                target: request.target,
                phase: 'failed',
                code: 'operation-error',
                error: '当前 profile 没有插件管理能力',
            };
            store.writePluginOp(failed);
            await deferred.deliver(failed);
            return;
        }
        let extra;
        try {
            extra = request.action === 'install'
                ? installOutcome(await outsideHmrTransaction(ctx, () => manager.installBundle(request.spec ?? request.target, {
                    ...(request.approvedBuilds === undefined || request.approvedBuilds.length === 0
                        ? {}
                        : { approvedBuilds: request.approvedBuilds }),
                })))
                : request.action === 'update'
                    ? updateOutcome(await outsideHmrTransaction(ctx, () => resolveUpdate(request)))
                    : enablementOutcome(await outsideHmrTransaction(ctx, () => manager.setBundleEnabled(request.target, request.action === 'enable')));
        }
        catch (err) {
            extra = err instanceof PluginRefusal
                ? { phase: 'failed', code: err.code, error: err.message }
                : { phase: 'failed', code: 'operation-error', error: errorText(err) };
        }
        const state = {
            startedAt,
            action: request.action,
            target: request.target,
            ...(request.notify === undefined ? {} : { notify: request.notify }),
            ...extra,
        };
        store.writePluginOp(state);
        // 启 / 停用不改变装了哪个版本：更新缓存要留着，列表还得显示新版本箭头
        if (state.phase === 'done' && request.action !== 'enable' && request.action !== 'disable') {
            forgetUpdate(state.name ?? request.target);
        }
        const after = entryUids(loader);
        if (entryReplaced(before, after, ENTRY_ID) !== true) {
            await deferred.deliver(state);
        }
    };
    return {
        async list() {
            const manager = managerOf();
            if (manager === undefined)
                throw new Error('当前 profile 没有插件管理能力');
            return await manager.listBundles();
        },
        async find(name) {
            const manager = managerOf();
            if (manager === undefined)
                return undefined;
            const bundles = await manager.listBundles();
            return bundles.find((bundle) => bundle.name === name);
        },
        pending() {
            const state = store.readPluginOp();
            if (state === undefined || state.phase !== undefined)
                return undefined;
            if (Date.now() - state.startedAt > NOTICE_STALE_MS)
                return undefined;
            return state;
        },
        run(request) {
            const startedAt = Date.now();
            // 本插件可能被 reconcile 换掉，loader 在这一轮开始时抓一次并带到执行结束
            const loader = loaderOf();
            const before = entryUids(loader);
            // 先只记「在装什么、往哪回」：结论要等宿主返回才知道，写在这里的是待补发记录
            store.writePluginOp({
                startedAt,
                action: request.action,
                target: request.target,
                ...(request.notify === undefined ? {} : { notify: request.notify }),
            });
            // 脱离当前 fiber：命令处理器返回后这个 fiber 可能被 reconcile 掉
            const timer = setTimeout(() => {
                void execute(request, startedAt, before, loader).catch((err) => {
                    logger.warn(`插件操作执行失败: ${errorText(err)}`);
                });
            }, OP_DELAY_MS);
            timer.unref?.();
        },
        state() {
            return store.readPluginOp();
        },
        updates() {
            return store.readUpdateCache();
        },
        async checkUpdates() {
            const manager = managerOf();
            if (manager === undefined)
                return { checked: 0, versions: {}, failed: [] };
            const bundles = await manager.listBundles();
            // 旧结果只用来兜单个包的查询失败，不能整体沿用：退装的包要消失
            const previous = store.readUpdateCache()?.versions ?? {};
            const versions = {};
            const failed = [];
            let checked = 0;
            for (const bundle of bundles) {
                // 只有 registry 安装的包能由 listVersions 查新版本；本地 tgz / 目录、Git 安装都没有 update
                if (!bundle.installed || bundle.official || bundle.update !== 'registry')
                    continue;
                checked += 1;
                try {
                    const list = await manager.listVersions(bundle.name);
                    if (list.status !== 'listed') {
                        // 查不到不等于没有更新：沿用上一轮已知结果，并把这一包记为没查通
                        const kept = previous[bundle.name];
                        if (kept !== undefined)
                            versions[bundle.name] = kept;
                        failed.push(bundle.name);
                        logger.debug(`跳过插件更新检查 (${bundle.name}): ${list.problem}`);
                        continue;
                    }
                    const picked = pickLatestVersion(list.versions);
                    if (picked !== undefined)
                        versions[bundle.name] = picked.version;
                }
                catch (err) {
                    const kept = previous[bundle.name];
                    if (kept !== undefined)
                        versions[bundle.name] = kept;
                    failed.push(bundle.name);
                    logger.debug(`检查插件更新失败 (${bundle.name}): ${errorText(err)}`);
                }
            }
            store.writeUpdateCache({ checkedAt: Date.now(), versions });
            return { checked, versions, failed };
        },
        async announce() {
            await deferred.announce();
        },
    };
}
//# sourceMappingURL=index.js.map