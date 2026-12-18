import { changedEntries, entryReplaced, entryUids } from "../entries.js";
import { errorText } from "../../errors.js";
import { outsideTransactionOf } from "../lifecycle.js";
import { createDeferredNotice } from "../plugins/shared.js";
/** 本插件在组合里的 entry id（bundle patch 与用户配置都按它定位，是兼容契约） */
const ENTRY_ID = 'qqterm';
/** 回复之后再重载：给被动回复留出送达时间 */
const RELOAD_DELAY_MS = 200;
/**
 * 在「不在 HMR 事务里」的上下文执行。
 *
 * 本插件若是上一轮重载装进来的，它整个 async 上下文都继承了 `executing = true`
 * （fiber 是在事务里创建的），再调 `runExclusive` 就会被判成嵌套事务。
 * `exit()` 临时清掉这个继承值，新事务才开得起来。
 */
function outsideTransaction(hmr, operation) {
    return Promise.resolve(outsideTransactionOf(hmr.executing, operation));
}
/** 提交一次重载；拿不到 executing 又撞上嵌套时，退化成直接调用（此时已在事务上下文里） */
async function reloadOnce(hmr) {
    try {
        return await outsideTransaction(hmr, () => hmr.runExclusive(async () => hmr.reconcileProfile()));
    }
    catch (err) {
        // 宿主没有暴露 executing 的 exit 时无法显式退出事务，只能按嵌套错误文案退化；
        // 能拿到 exit 时上面已退出上下文，不再吞掉同名的真实失败。
        const canExit = typeof hmr.executing?.exit === 'function';
        if (!canExit && err instanceof Error && err.message.includes('cannot be nested')) {
            return await hmr.reconcileProfile();
        }
        throw err;
    }
}
export function createReloader(ctx, logger) {
    const services = ctx;
    /**
     * 按需读服务：hmr 可能晚于本插件的 apply 才注册，启动时快照会误判成不可用。
     * 本插件被换掉之后旧 ctx 不可再访问，所以 run() 入口处取一次并持有到调度结束。
     */
    const service = (name) => services.get?.(name);
    let built;
    const requireBuilt = () => {
        if (built === undefined)
            throw new Error('热重载尚未 wire');
        return built;
    };
    return {
        wire(options) {
            if (built !== undefined)
                throw new Error('热重载已 wire');
            const store = options.store;
            const deferred = createDeferredNotice({
                read: () => store.readReloadState(),
                write: (state) => store.writeReloadState(state),
                expire: (state) => ({ ...state, phase: 'failed', error: '重载超时' }),
                present: options.present,
                warnLabel: '热重载结果通知失败',
                logger,
            });
            built = { store, deferred };
        },
        get available() {
            return service('hmr') !== undefined;
        },
        run(notice) {
            const { store, deferred } = requireBuilt();
            const startedAt = Date.now();
            const hmr = service('hmr');
            const loader = service('loader');
            const before = entryUids(loader);
            if (hmr === undefined) {
                const failed = {
                    phase: 'failed',
                    startedAt,
                    ...(notice === undefined ? {} : { notify: notice }),
                    error: '当前 profile 没有热重载能力',
                };
                store.writeReloadState(failed);
                void deferred.deliver(failed);
                return;
            }
            // 先只记「往哪回」：结论要等 reconcile 跑完才知道，写在这里的就是待补发记录
            store.writeReloadState({
                startedAt,
                ...(notice === undefined ? {} : { notify: notice }),
            });
            // 脱离当前 fiber：命令处理器返回后这个 fiber 就会被 dispose
            const timer = setTimeout(() => {
                void reloadOnce(hmr)
                    .then(async (result) => {
                    const after = entryUids(loader);
                    const replaced = changedEntries(before, after);
                    const done = {
                        phase: 'done',
                        startedAt,
                        ...(notice === undefined ? {} : { notify: notice }),
                        ...(replaced === undefined ? {} : { replaced }),
                        ...(result.restartReason === undefined ? {} : { restartReason: result.restartReason }),
                    };
                    store.writeReloadState(done);
                    // 自己没被换掉就没有新的 ready，只能由当前实例补发
                    if (entryReplaced(before, after, ENTRY_ID) !== true)
                        await deferred.deliver(done);
                })
                    .catch((err) => {
                    const after = entryUids(loader);
                    const replaced = changedEntries(before, after);
                    const failed = {
                        phase: 'failed',
                        startedAt,
                        ...(notice === undefined ? {} : { notify: notice }),
                        ...(replaced === undefined ? {} : { replaced }),
                        error: errorText(err),
                    };
                    store.writeReloadState(failed);
                    logger.warn(`插件热重载失败: ${errorText(err)}`);
                    if (entryReplaced(before, after, ENTRY_ID) !== true)
                        void deferred.deliver(failed);
                });
            }, RELOAD_DELAY_MS);
            timer.unref?.();
        },
        state() {
            return requireBuilt().store.readReloadState();
        },
        async announce() {
            await requireBuilt().deferred.announce();
        },
    };
}
//# sourceMappingURL=index.js.map