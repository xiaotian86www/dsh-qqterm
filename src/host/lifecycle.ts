/** 宿主 HMR 事务的 AsyncLocalStorage 形状（只用到判断与退出） */
export interface HostExecutingLike {
  getStore?: () => unknown;
  exit?: <R>(callback: () => R) => R;
}

/** 在指定 executing 上下文之外执行。 */
export function outsideTransactionOf<T>(executing: HostExecutingLike | undefined, run: () => T): T {
  if (executing === undefined || typeof executing.exit !== 'function') return run();
  return executing.exit(run);
}

/**
 * 在宿主 HMR 事务上下文之外执行。
 * 宿主的「正在应用变更」标记是 AsyncLocalStorage；长生命周期对象（socket、定时器）
 * 应避免继承它，否则后续写配置会被宿主判成嵌套事务。hmr 不存在时按原样执行。
 */
export function outsideHmrTransaction<T>(ctxLike: unknown, run: () => T): T {
  let executing: HostExecutingLike | undefined;
  try {
    const hmr = (ctxLike as { get?: (name: string) => unknown })?.get?.('hmr') as
      | { executing?: HostExecutingLike }
      | undefined;
    executing = hmr?.executing;
    if (executing?.getStore?.() !== true) return run();
  } catch {
    return run();
  }
  return outsideTransactionOf(executing, run);
}

export interface HostLifecycleOptions {
  name: string;
  onStart: () => void;
  onStop: () => Promise<void> | void;
}

/** 把长生命周期启动/停止挂到宿主 effect 上；HMR 事务隔离留在宿主层。 */
export function attachHostLifecycle(ctx: unknown, options: HostLifecycleOptions): void {
  (ctx as { effect(fn: () => (() => Promise<void> | void) | void, name?: string): void })
    .effect(() => {
      outsideHmrTransaction(ctx, options.onStart);
      return options.onStop;
    }, options.name);
}
