import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { errorMessage } from "../errors.js";
import { createPlatformConnection, REPLY_WINDOW_MS, } from "../platform/index.js";
import { HostStateStore, ReplyIdsStore, SessionPrefsStore } from "../persistence/index.js";
import { attachHostLifecycle, createHostAdapter, createPluginInstaller, createReloader, startUpdateCheck, } from "../host/index.js";
import { createShellPort } from "../shell/index.js";
import { createOutbound, Outbox } from "../transport/index.js";
import { createFeatureRuntime, } from "../features/index.js";
/** 装配根的显式句柄：所有长生命周期对象都由它持有，停止顺序也由它决定。 */
export class GatewayRoot {
    platform;
    features;
    sender;
    stopUpdateCheck;
    logger;
    stopped = false;
    constructor(ctx, agents, config, logger, options) {
        this.logger = logger;
        const pluginHome = resolve(homedir(), '.dsh-qqterm');
        const mediaRoot = resolve(pluginHome, 'media');
        const host = createHostAdapter(ctx, logger);
        const replyPersistence = new ReplyIdsStore({
            appId: config.appId,
            logger,
            ttlMs: REPLY_WINDOW_MS,
            file: resolve(pluginHome, 'reply-ids.json'),
        });
        const connection = createPlatformConnection(config, logger, replyPersistence, {
            gatewayDir: resolve(pluginHome, 'gateway'),
            mediaRoot,
        });
        const hostState = new HostStateStore({ profileDir: options.profileDir ?? '', homeDir: pluginHome, logger });
        const sessionPrefs = new SessionPrefsStore({
            path: resolve(pluginHome, 'model-prefs.json'),
            logger,
            debug: config.debug,
        });
        const outbox = new Outbox({ logger, classify: connection.chat.classify });
        const sender = createOutbound({
            chat: connection.chat,
            logger,
            outbox,
            sendFile: connection.sendFile,
            sendImage: connection.sendImage,
            isOwner: connection.chat.isOwner,
        });
        this.sender = sender;
        const sendText = (body, ttlMs = connection.defaultTextTtlMs) => {
            sender.port.text(body, ttlMs);
        };
        const reloader = createReloader(ctx, logger, { store: hostState, notify: sendText });
        const installer = createPluginInstaller(ctx, logger, { store: hostState, notify: sendText });
        const features = createFeatureRuntime({
            agents,
            host,
            config,
            logger,
            outbound: sender.port,
            shell: createShellPort(config),
            reloader,
            installer,
            prefs: sessionPrefs,
            fallbackWorkspacePath: resolve(pluginHome, 'workspace'),
        });
        this.features = features;
        options.onCommandsReady?.(features.commands);
        // 处理器在连接启动前一次交给平台根；装配完成后不再回填。
        this.platform = connection.attach({
            inbound: async (message) => {
                void sender.control.flush();
                await features.inbound.message(message);
            },
            button: (raw, clicker) => sender.control.handleButton(raw, clicker),
            connected: (event) => {
                logger.info(`Bot ${event} appId=${config.appId}`);
                void sender.control.flush();
                features.restoreCurrentSession();
                void reloader.announce().catch((err) => {
                    logger.warn(`热重载结果播报失败: ${errorMessage(err)}`);
                });
                void installer.announce().catch((err) => {
                    logger.warn(`插件操作结果播报失败: ${errorMessage(err)}`);
                });
                this.platform.syncPanels(features.commands);
                this.platform.syncMenu(features.commands);
            },
            disconnected: () => {
                sender.control.drop();
                features.releaseAll('gateway');
            },
        });
        outbox.onChannelBroken((reason) => {
            sender.control.drop();
            features.releaseAll(`auth: ${reason}`);
        });
        this.stopUpdateCheck = startUpdateCheck(installer, logger);
    }
    start() {
        this.logger.info('Starting bot');
        this.platform.run();
    }
    async stop() {
        if (this.stopped)
            return;
        this.stopped = true;
        this.logger.info('Shutting down');
        this.stopUpdateCheck();
        await this.platform.stop();
        await this.features.disposeAll();
        this.sender.control.dispose();
        this.sender.control.drop();
        this.platform.dispose();
    }
}
export async function bootstrapGateway(ctx, agents, config, logger, options = {}) {
    const root = new GatewayRoot(ctx, agents, config, logger, options);
    attachHostLifecycle(ctx, {
        name: 'qqterm.lifecycle',
        onStart: () => root.start(),
        onStop: () => root.stop(),
    });
}
//# sourceMappingURL=bootstrap.js.map