import { BindingService } from "./binding-service.js";
import { mountBindRoutes } from "./bind-routes.js";
import { createBrowserPresenter, createTerminalPresenter, isDesktopHost } from "./presenters.js";
import { persistCredentialsToProfile } from "./persist.js";
export { persistCredentialsToProfile } from "./persist.js";
export function createSetupRuntime() {
    const services = new Set();
    const disposeService = (service) => {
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
            ctx.effect(() => () => {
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
                ...(options.getSessionFeatureEnabled === undefined ? {} : { getSessionFeatureEnabled: options.getSessionFeatureEnabled }),
                ...(options.onSetSessionFeatureEnabled === undefined ? {} : { onSetSessionFeatureEnabled: options.onSetSessionFeatureEnabled }),
                profileDir: options.profileDir,
            });
            try {
                return await service.start();
            }
            finally {
                services.delete(service);
            }
        },
        registerBoundCredentialRoutes(ctx, logger, appId, config, panelCommands, profileDir, sessionFeature) {
            mountBindRoutes(ctx, null, logger, {
                boundAppId: () => appId,
                onManualCredentials: (credentials) => persistCredentials(credentials, logger, profileDir),
                currentConfig: () => config,
                ...(panelCommands === undefined ? {} : { panelCommands }),
                profileDir,
                ...(sessionFeature?.getSessionFeatureEnabled === undefined ? {} : { getSessionFeatureEnabled: sessionFeature.getSessionFeatureEnabled }),
                ...(sessionFeature?.onSetSessionFeatureEnabled === undefined ? {} : { onSetSessionFeatureEnabled: sessionFeature.onSetSessionFeatureEnabled }),
            });
        },
        dispose() {
            for (const service of [...services])
                disposeService(service);
        },
    };
}
/** 手动凭据持久化（失败时返回可展示的错误） */
function persistCredentials(credentials, logger, profileDir) {
    const persisted = persistCredentialsToProfile(credentials, profileDir, logger);
    return persisted
        ? { persisted: true }
        : { persisted: false, error: '无法定位 profile 目录或写入失败，请改用环境变量配置' };
}
//# sourceMappingURL=index.js.map