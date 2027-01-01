import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { errorMessage } from "../errors.js";
import { createPlatformConnection, REPLY_WINDOW_MS, } from "../platform/index.js";
import { HostStateStore, ReplyIdsStore, SessionPrefsStore } from "../persistence/index.js";
import { attachHostLifecycle, createHostAdapter, createPluginInstaller, } from "../host/index.js";
import { createShellPort } from "../shell/index.js";
import { createOutbound } from "../transport/index.js";
import { createFeatureRuntime, createPluginResultPresenter, } from "../features/index.js";
/** 装配根句柄：持有所有长生命周期对象并决定停止顺序。 */
export class GatewayRoot {
    agents;
    options;
    sender;
    connection;
    installer;
    features;
    replyPersistence;
    hostState;
    prefs;
    host;
    shell;
    fallbackWorkspacePath;
    logger;
    wired = false;
    stopped = false;
    constructor(ctx, agents, config, logger, options) {
        this.options = options;
        this.logger = logger;
        const pluginHome = resolve(homedir(), '.dsh-qqterm');
        const mediaRoot = resolve(pluginHome, 'media');
        this.fallbackWorkspacePath = resolve(pluginHome, 'workspace');
        this.host = createHostAdapter(ctx, logger);
        this.agents = this.host.agents?.() ?? agents;
        this.replyPersistence = new ReplyIdsStore({
            appId: config.appId,
            logger,
            ttlMs: REPLY_WINDOW_MS,
            file: resolve(pluginHome, 'reply-ids.json'),
        });
        this.connection = createPlatformConnection(config, logger, {
            gatewayDir: resolve(pluginHome, 'gateway'),
            mediaRoot,
        });
        this.hostState = new HostStateStore({ profileDir: options.profileDir ?? '', homeDir: pluginHome, logger });
        this.prefs = new SessionPrefsStore({
            path: resolve(pluginHome, 'model-prefs.json'),
            logger,
            debug: config.debug,
        });
        this.sender = createOutbound(logger);
        this.installer = createPluginInstaller(ctx, logger);
        this.shell = createShellPort(config);
        this.features = createFeatureRuntime(config, logger);
    }
    /** 注入跨层依赖并接好处理器；只允许调用一次。 */
    wire() {
        if (this.wired)
            throw new Error('网关已 wire');
        this.wired = true;
        const { connection, sender, installer, features, logger } = this;
        let outbound;
        let feature;
        const platform = connection.wire({
            replyPersistence: this.replyPersistence,
            isSessionFeatureEnabled: () => features.isSessionFeatureEnabled(),
        }, {
            inbound: async (message) => {
                await feature.inbound.message(message);
            },
            button: (raw, clicker) => outbound.button(raw, clicker),
            visibleCommands: () => feature.visibleCommands(),
        });
        outbound = sender.wire({
            chat: platform.chat,
            classify: platform.chat.classify,
            sendFile: platform.sendFile,
            sendImage: platform.sendImage,
            isOwner: platform.chat.isOwner,
            onChannelBroken: (reason) => {
                logger.warn(`通道失效，停止网关: ${reason}`);
                void this.stop().catch((err) => {
                    logger.warn(`通道失效后的停止失败: ${errorMessage(err)}`);
                });
            },
        });
        const presenter = createPluginResultPresenter(outbound.port);
        const plugin = installer.wire({ store: this.hostState, present: presenter.pluginOp });
        feature = features.wire({
            agents: this.agents,
            host: this.host,
            outbound: outbound.port,
            shell: this.shell,
            installer: plugin,
            prefs: this.prefs,
            fallbackWorkspacePath: this.fallbackWorkspacePath,
            refreshCommands: () => connection.refreshCommands(),
        });
        this.options.onCommandsReady?.(feature.visibleCommands);
    }
    start() {
        if (!this.wired)
            throw new Error('网关尚未 wire');
        this.logger.info('Starting bot');
        this.connection.start();
        this.installer.start();
        this.features.start();
    }
    async stop() {
        if (this.stopped)
            return;
        this.stopped = true;
        this.logger.info('Shutting down');
        await this.features.stop();
        this.installer.stop();
        await this.sender.stop();
        await this.connection.stop();
    }
    isSessionFeatureEnabled() {
        return this.features.isSessionFeatureEnabled();
    }
    /** Web 设置与 QQ 命令改同一状态；保存后立即同步 QQ 菜单与面板。 */
    async setSessionFeatureEnabled(enabled) {
        this.features.setSessionFeatureEnabled(enabled);
        await this.connection.refreshCommands();
    }
}
export async function bootstrapGateway(ctx, agents, config, logger, options = {}) {
    const root = new GatewayRoot(ctx, agents, config, logger, options);
    root.wire();
    attachHostLifecycle(ctx, {
        name: 'qqterm.lifecycle',
        onStart: () => root.start(),
        onStop: () => root.stop(),
    });
    return root;
}
//# sourceMappingURL=bootstrap.js.map