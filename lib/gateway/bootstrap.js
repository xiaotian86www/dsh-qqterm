import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { errorMessage } from "../errors.js";
import { createPlatformRuntime, REPLY_WINDOW_MS } from "../platform/index.js";
import { HostStateStore, ReplyIdsStore, SessionPrefsStore } from "../persistence/index.js";
import { attachHostLifecycle, createHostAdapter, createPluginInstaller, createReloader, startUpdateCheck, } from "../host/index.js";
import { ModelResolver } from "../model/index.js";
import { createShellPort } from "../shell/index.js";
import { startMediaCleanup } from "../platform/index.js";
import { createOutbound, Outbox } from "../transport/index.js";
import { createFeatureRuntime, } from "../features/index.js";
import { createGatewaySupervisor } from "./supervisor.js";
export async function bootstrapGateway(ctx, agents, config, logger, options = {}) {
    const pluginHome = resolve(homedir(), '.dsh-qqterm');
    const mediaRoot = resolve(pluginHome, 'media');
    const hostPort = createHostAdapter(ctx, logger);
    const modelResolver = new ModelResolver(hostPort, logger);
    const replyPersistence = new ReplyIdsStore({
        appId: config.appId,
        logger,
        ttlMs: REPLY_WINDOW_MS,
        file: resolve(pluginHome, 'reply-ids.json'),
    });
    const platform = createPlatformRuntime(config, logger, replyPersistence, {
        gatewayDir: resolve(pluginHome, 'gateway'),
        mediaRoot,
    });
    const hostState = new HostStateStore({ profileDir: options.profileDir ?? '', homeDir: pluginHome, logger });
    const sessionPrefs = new SessionPrefsStore({
        path: resolve(pluginHome, 'model-prefs.json'),
        logger,
        debug: config.debug,
    });
    const supervisor = createGatewaySupervisor({
        start: (signal) => platform.start(signal),
        logger,
    });
    const senderHolder = {};
    const featuresRef = {};
    const outbox = new Outbox({
        logger,
        classify: platform.chat.classify,
        // 鉴权失败 = 整条渠道没了：丢掉积压，释放全部持有（会话仍在宿主里跑）
        onChannelBroken: (reason) => {
            senderHolder.current?.drop();
            featuresRef.current?.releaseAll(`auth: ${reason}`);
        },
    });
    const sender = createOutbound({
        chat: platform.chat,
        logger,
        outbox,
        sendFile: platform.sendFile,
        sendImage: platform.sendImage,
        isOwner: platform.chat.isOwner,
    });
    senderHolder.current = sender;
    const sendText = (body, ttlMs = platform.defaultTextTtlMs) => {
        sender.text(body, ttlMs);
    };
    const outboundPort = {
        text: sendText,
        file: (path) => { void sender.file(path); },
        image: (bytes) => { void sender.image(bytes); },
        ask: sender.ask,
    };
    platform.setButtonHandler((raw, clicker) => sender.handleButton(raw, clicker));
    const reloader = createReloader(ctx, logger, { store: hostState, notify: sendText });
    const installer = createPluginInstaller(ctx, logger, { store: hostState, notify: sendText });
    const features = createFeatureRuntime({
        agents,
        host: hostPort,
        model: modelResolver,
        config,
        logger,
        outbound: outboundPort,
        shell: createShellPort(config),
        reloader,
        installer,
        prefs: sessionPrefs,
        fallbackWorkspacePath: resolve(pluginHome, 'workspace'),
    });
    featuresRef.current = features;
    options.onCommandsReady?.(features.commands);
    platform.setInbound(async (message) => {
        // 能收到消息就说明通道通了：先把上次没发出去的补发掉，再处理这一条
        void sender.flush();
        await features.inbound.message(message);
    });
    platform.onConnected((event) => {
        supervisor.markConnected();
        logger.info(`Bot ${event} appId=${config.appId}`);
        void sender.flush();
        features.restoreCurrentSession();
        void reloader.announce().catch((err) => {
            logger.warn(`热重载结果播报失败: ${errorMessage(err)}`);
        });
        void installer.announce().catch((err) => {
            logger.warn(`插件操作结果播报失败: ${errorMessage(err)}`);
        });
        platform.syncPanels(features.commands);
        platform.syncMenu(features.commands);
    });
    platform.onDisconnected(() => {
        sender.drop();
        features.releaseAll('gateway');
    });
    startMediaCleanup(ctx, mediaRoot, config.media.ttlHours, logger);
    startUpdateCheck(ctx, installer, logger);
    attachHostLifecycle(ctx, {
        name: 'qqterm.lifecycle',
        onStart: () => {
            logger.info(`Starting bot (appId=${config.appId})`);
            supervisor.run();
        },
        onStop: async () => {
            logger.info('Shutting down');
            await supervisor.stop();
            await features.disposeAll();
            sender.dispose();
            platform.dispose();
        },
    });
}
//# sourceMappingURL=bootstrap.js.map