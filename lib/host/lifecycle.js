export function outsideTransactionOf(executing, run) {
    if (executing === undefined || typeof executing.exit !== 'function')
        return run();
    return executing.exit(run);
}
/**
 * 在宿主 HMR 事务上下文之外执行。宿主的「正在应用变更」标记是 AsyncLocalStorage；
 * 长生命周期对象（socket、定时器）继承它，后续写配置会被宿主判成嵌套事务。
 */
export function outsideHmrTransaction(ctxLike, run) {
    let executing;
    try {
        const hmr = ctxLike?.get?.('hmr');
        executing = hmr?.executing;
        if (executing?.getStore?.() !== true)
            return run();
    }
    catch {
        return run();
    }
    return outsideTransactionOf(executing, run);
}
export function attachHostLifecycle(ctx, options) {
    ctx
        .effect(() => {
        outsideHmrTransaction(ctx, options.onStart);
        return options.onStop;
    }, options.name);
}
//# sourceMappingURL=lifecycle.js.map