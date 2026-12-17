/**
 * 插件安装 / 更新 / 启停 — 把宿主的 `pluginManager` 包装成一条 QQ 命令能用的能力。
 *
 * 三条硬约束决定了这里的形状：
 *   1. `installBundle` / `updateBundle` 内部会 reconcile profile，可能把 qqterm
 *      自己 dispose 掉。命令处理器必须先回执、再把工作交给脱离当前 fiber 的定时器。
 *   2. 结论只有落盘才能活过 dispose：新 fiber 连上时读状态文件补发，读不到就等
 *      下一次 ready 或下一条命令前的补发。
 *   3. 宿主的 HMR 事务是 AsyncLocalStorage：本 fiber 若是在上一轮事务里创建的，
 *      直接提交会被判成嵌套事务，必须先 `exit()`（见 `outsideHmrTransaction`）。
 */
import type { Context } from '@deepseek-ai/cordis';
import { entryReplaced, entryUids, type LoaderLike } from '../entries.ts';
import { errorText } from '../../errors.ts';
import { outsideHmrTransaction } from '../lifecycle.ts';
import type { Logger } from '../../types.ts';
import type { OutboundPort } from '../../features/ports.ts';
import {
  type PluginOpState,
  type PluginUpdateCache,
  type PluginUpdateCheck,
} from './state.ts';
import type { HostStatePersistence } from '../persistence.ts';
import { pickLatestVersion, renderPluginResult } from '../../features/commands/plugin-format.ts';
import type { PluginInstaller, PluginOpRequest } from '../../features/commands/plugin-admin.ts';
import { createDeferredNotice, NOTICE_STALE_MS } from './shared.ts';
export type { PluginInstaller, PluginOpRequest };
export { startUpdateCheck } from './updater.ts';
import type {
  BundleInfoLike,
  ChangeResultLike,
  PluginManagerLike,
  PluginUpdateResultLike,
} from './types.ts';

/** 本插件在组合里的 entry id（与 bundle patch 的 entry id 一致） */
const ENTRY_ID = 'qqterm';

/** 回执之后再开工：给被动回复留出送达时间 */
const OP_DELAY_MS = 200;

export interface PluginInstallerOptions {
  /** 状态存取：装配处注入持久层实现，单测用内存替身 */
  store: HostStatePersistence;
  /** 发结果通知：装配处注入一体的发送（只发这一句），不在能力模块里现建发送器 */
  notify: OutboundPort['text'];
}

/** 带原因码的拒绝：宿主的 listVersions 用返回值表达，这里统一成异常便于收口 */
class PluginRefusal extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** 更新结果：要么「已是最新」，要么是宿主的一次真实更新 */
type UpdateOutcome =
  | { kind: 'up-to-date'; version: string }
  | { kind: 'result'; value: PluginUpdateResultLike };

/** 安装结果 → 状态字段 */
function installOutcome(result: ChangeResultLike): Partial<PluginOpState> {
  if (result.pendingBuilds !== undefined && result.pendingBuilds.length > 0) {
    return { phase: 'failed', code: 'pending-builds', pendingBuilds: [...result.pendingBuilds] };
  }
  if (result.application === 'failed') {
    return { phase: 'failed', code: result.error?.code, error: result.error?.diagnostic };
  }
  if (result.application === 'cancelled') return { phase: 'failed', code: 'cancelled' };
  return {
    phase: 'done',
    application: result.application,
    version: result.version,
    ...(result.bundle === undefined ? {} : { name: result.bundle }),
  };
}

/** 启用 / 停用结果 → 状态字段（没有版本、也没有构建批准，只看 application） */
function enablementOutcome(result: ChangeResultLike): Partial<PluginOpState> {
  if (result.application === 'failed') {
    return { phase: 'failed', code: result.error?.code, error: result.error?.diagnostic };
  }
  if (result.application === 'cancelled') return { phase: 'failed', code: 'cancelled' };
  return { phase: 'done', application: result.application };
}

/** 更新结果 → 状态字段 */
function updateOutcome(outcome: UpdateOutcome): Partial<PluginOpState> {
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

/** 装配根持有的句柄：wire 只出现在这里，功能层只看到 PluginInstaller。 */
export interface PluginInstallerHandle extends PluginInstaller {
  wire(options: PluginInstallerOptions): void;
}

export function createPluginInstaller(ctx: Context, logger: Logger): PluginInstallerHandle {
  let built: PluginInstaller | undefined;
  const requireBuilt = (): PluginInstaller => {
    if (built === undefined) throw new Error('插件管理尚未 wire');
    return built;
  };
  return {
    wire(options) {
      if (built !== undefined) throw new Error('插件管理已 wire');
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

function buildPluginInstaller(
  ctx: Context,
  logger: Logger,
  options: PluginInstallerOptions,
): PluginInstaller {
  const services = ctx as unknown as { get?: (name: string) => unknown };
  // 软依赖使用点现查：组合包注册服务可能晚于插件创建
  const managerOf = (): PluginManagerLike | undefined => services.get?.('pluginManager') as PluginManagerLike | undefined;
  const loaderOf = (): LoaderLike | undefined => services.get?.('loader') as LoaderLike | undefined;
  const notify = options.notify;
  const store = options.store;

  /**
   * 后台等结果：reconcile 在 install 返回前完成，新 fiber 的 ready 常早于落盘，
   * 所以看到「还在跑」不能直接放弃。只等自己这一轮（startedAt 变了就让位）。
   */
  const deferred = createDeferredNotice<PluginOpState>({
    read: () => store.readPluginOp(),
    write: (state) => store.writePluginOp(state),
    expire: (state) => ({ ...state, phase: 'failed', code: 'timeout' }),
    render: renderPluginResult,
    notify,
    warnLabel: '插件操作结果通知失败',
    logger,
  });

  /** 解析更新目标：没给版本时问 registry，选一个可升级的版本 */
  const resolveUpdate = async (request: PluginOpRequest): Promise<UpdateOutcome> => {
    const manager = managerOf();
    if (manager === undefined) throw new PluginRefusal('operation-error', '当前 profile 没有插件管理能力');
    let version = request.version;
    if (version === undefined) {
      const list = await manager.listVersions(request.target);
      if (list.status === 'refused') throw new PluginRefusal(list.problem, list.reason);
      const picked = pickLatestVersion(list.versions);
      if (picked === undefined) return { kind: 'up-to-date', version: list.installed };
      version = picked.version;
    }
    return { kind: 'result', value: await manager.updateBundle(request.target, version) };
  };

  /** 装到新版本后把该包从「可更新」缓存里划掉，等下一轮检查重新判断 */
  const forgetUpdate = (name: string): void => {
    const cache = store.readUpdateCache();
    if (cache === undefined || cache.versions[name] === undefined) return;
    const versions = { ...cache.versions };
    delete versions[name];
    store.writeUpdateCache({ checkedAt: cache.checkedAt, versions });
  };

  /** 真正干活：先落状态，再决定由谁补发结果 */
  const execute = async (
    request: PluginOpRequest,
    startedAt: number,
    before: ReturnType<typeof entryUids> | undefined,
    loader: LoaderLike | undefined,
  ): Promise<void> => {
    const manager = managerOf();
    if (manager === undefined) {
      const failed: PluginOpState = {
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

    let extra: Partial<PluginOpState>;
    try {
      extra = request.action === 'install'
        ? installOutcome(await outsideHmrTransaction(ctx, () =>
          manager.installBundle(request.spec ?? request.target, {
            ...(request.approvedBuilds === undefined || request.approvedBuilds.length === 0
              ? {}
              : { approvedBuilds: request.approvedBuilds }),
          })))
        : request.action === 'update'
          ? updateOutcome(await outsideHmrTransaction(ctx, () => resolveUpdate(request)))
          : enablementOutcome(await outsideHmrTransaction(ctx, () =>
            manager.setBundleEnabled(request.target, request.action === 'enable')));
    } catch (err) {
      extra = err instanceof PluginRefusal
        ? { phase: 'failed', code: err.code, error: err.message }
        : { phase: 'failed', code: 'operation-error', error: errorText(err) };
    }

    const state: PluginOpState = {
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
    async list(): Promise<BundleInfoLike[]> {
      const manager = managerOf();
      if (manager === undefined) throw new Error('当前 profile 没有插件管理能力');
      return await manager.listBundles();
    },

    async find(name: string): Promise<BundleInfoLike | undefined> {
      const manager = managerOf();
      if (manager === undefined) return undefined;
      const bundles = await manager.listBundles();
      return bundles.find((bundle) => bundle.name === name);
    },

    pending(): PluginOpState | undefined {
      const state = store.readPluginOp();
      if (state === undefined || state.phase !== undefined) return undefined;
      if (Date.now() - state.startedAt > NOTICE_STALE_MS) return undefined;
      return state;
    },

    run(request: PluginOpRequest): void {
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
        void execute(request, startedAt, before, loader).catch((err: unknown): void => {
          logger.warn(`插件操作执行失败: ${errorText(err)}`);
        });
      }, OP_DELAY_MS);
      timer.unref?.();
    },

    state(): PluginOpState | undefined {
      return store.readPluginOp();
    },

    updates(): PluginUpdateCache | undefined {
      return store.readUpdateCache();
    },

    async checkUpdates(): Promise<PluginUpdateCheck> {
      const manager = managerOf();
      if (manager === undefined) return { checked: 0, versions: {}, failed: [] };
      const bundles = await manager.listBundles();
      // 旧结果只用来兜单个包的查询失败，不能整体沿用：退装的包要消失
      const previous = store.readUpdateCache()?.versions ?? {};
      const versions: Record<string, string> = {};
      const failed: string[] = [];
      let checked = 0;

      for (const bundle of bundles) {
        // 只有 registry 安装的包能由 listVersions 查新版本；本地 tgz / 目录、Git 安装都没有 update
        if (!bundle.installed || bundle.official || bundle.update !== 'registry') continue;
        checked += 1;
        try {
          const list = await manager.listVersions(bundle.name);
          if (list.status !== 'listed') {
            // 查不到不等于没有更新：沿用上一轮已知结果，并把这一包记为没查通
            const kept = previous[bundle.name];
            if (kept !== undefined) versions[bundle.name] = kept;
            failed.push(bundle.name);
            logger.debug(`跳过插件更新检查 (${bundle.name}): ${list.problem}`);
            continue;
          }
          const picked = pickLatestVersion(list.versions);
          if (picked !== undefined) versions[bundle.name] = picked.version;
        } catch (err) {
          const kept = previous[bundle.name];
          if (kept !== undefined) versions[bundle.name] = kept;
          failed.push(bundle.name);
          logger.debug(`检查插件更新失败 (${bundle.name}): ${errorText(err)}`);
        }
      }

      store.writeUpdateCache({ checkedAt: Date.now(), versions });
      return { checked, versions, failed };
    },

    async announce(): Promise<void> {
      await deferred.announce();
    },
  };
}
