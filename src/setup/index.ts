/**
 * 凭据绑定编排 — setup/ 模块入口
 *
 * apply() 创建 SetupRuntime 并由它持有绑定服务：
 * 凭据缺失时发起扫码流程，已配置时注册常驻凭据路由；两条路共用持久化。
 * 绑定会话的生命周期归创建它的 fiber，不通过模块级单例互相接管。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Logger } from '../types.ts';
import type { PanelCommandWire } from '../panel-protocol.ts';
import { BindingService } from './binding-service.ts';
import { mountBindRoutes } from './bind-routes.ts';
import { createBrowserPresenter, createTerminalPresenter, isDesktopHost } from './presenters.ts';
import { persistCredentialsToProfile, type SetupCredentials } from './persist.ts';

export type { SetupCredentials } from './persist.ts';
export { persistCredentialsToProfile } from './persist.ts';
export { isDesktopHost } from './presenters.ts';

/** ensureCredentials 参数 */
export interface EnsureCredentialsOptions {
  logger: Logger;
  /** 装配根解析一次的 profile 目录 */
  profileDir?: string;
  /** 二维码 URL 的 source 标识 */
  source?: string;
  /** 当前生效配置（apply 时 loader 合并值；config 路由 GET 回显用） */
  config: Record<string, unknown>;
  /**
   * 已绑定态探测：扫码成功后本 fiber 直接启动网关时由调用方回填 appId。
   * 不依赖 HMR 重载也能让状态接口从 saving 收敛到 bound。
   */
  boundAppId?: () => string | null;
  /** 指令面板设置页的命令目录（网关未就绪时返回空数组） */
  panelCommands?: () => PanelCommandWire[];
}

/** setup 层交给装配根持有的对象：绑定会话的创建、挂载与统一释放都在这里。 */
export interface SetupRuntime {
  ensureCredentials(ctx: Context, options: EnsureCredentialsOptions): Promise<SetupCredentials | null>;
  registerBoundCredentialRoutes(
    ctx: Context,
    logger: Logger,
    appId: string,
    config: Record<string, unknown>,
    panelCommands?: () => PanelCommandWire[],
    profileDir?: string,
  ): void;
  dispose(): void;
}

export function createSetupRuntime(): SetupRuntime {
  const services = new Set<BindingService>();
  const disposeService = (service: BindingService): void => {
    services.delete(service);
    service.dispose();
  };

  return {
    async ensureCredentials(ctx, options) {
      const logger = options.logger;
      const source = options.source ?? 'dsh-qqterm';
      const service = new BindingService({ source, logger });
      services.add(service);

      // 生命周期归创建它的 fiber：卸载或 HMR 换掉 fiber 时终止本实例轮询。
      (ctx as unknown as { effect(fn: () => () => void, name?: string): void }).effect(() => () => {
        disposeService(service);
      }, 'qqterm.binding');

      if (!isDesktopHost()) {
        service.attach(createTerminalPresenter());
      }
      if (process.env.QQBOT_BIND_OPEN_BROWSER === '1') {
        service.attach(createBrowserPresenter(logger));
      }

      mountBindRoutes(ctx, service, logger, {
        ...(options.boundAppId === undefined ? {} : { boundAppId: options.boundAppId }),
        onManualCredentials: (credentials) => {
          disposeService(service);
          return persistCredentials(credentials, logger, options.profileDir);
        },
        currentConfig: () => options.config,
        ...(options.panelCommands === undefined ? {} : { panelCommands: options.panelCommands }),
        profileDir: options.profileDir,
      });

      try {
        return await service.start();
      } finally {
        services.delete(service);
      }
    },

    registerBoundCredentialRoutes(ctx, logger, appId, config, panelCommands, profileDir) {
      mountBindRoutes(ctx, null, logger, {
        boundAppId: () => appId,
        onManualCredentials: (credentials) => persistCredentials(credentials, logger, profileDir),
        currentConfig: () => config,
        ...(panelCommands === undefined ? {} : { panelCommands }),
        profileDir,
      });
    },

    dispose() {
      for (const service of [...services]) disposeService(service);
    },
  };
}

/** 手动凭据持久化（失败时返回可展示的错误） */
function persistCredentials(credentials: SetupCredentials, logger: Logger, profileDir?: string): { persisted: boolean; error?: string } {
  const persisted = persistCredentialsToProfile(credentials, profileDir, logger);
  return persisted
    ? { persisted: true }
    : { persisted: false, error: '无法定位 profile 目录或写入失败，请改用环境变量配置' };
}
