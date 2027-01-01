import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { errorMessage } from "../errors.js";
import { createMediaSender } from "./send-media.js";
import { ReplyStore } from "./reply-store.js";
import { createReplyAwareBot } from "./reply-bot.js";
import { createPlatformPort } from "./platform-port.js";
import { OutboundImages } from "./outbound-images.js";
import { setupMiddlewares } from "./middleware-setup.js";
import { createGatewaySession } from "./gateway-session.js";
import { toInboundMessage } from "./inbound-adapter.js";
import { formatPanelSummary, syncCommandPanels } from "./command-panel.js";
import { commandPanelCatalog } from "./panel-catalog.js";
import { syncCommandMenu } from "./command-menu.js";
import { buildUserAgent } from "./user-agent.js";
import { createGatewaySupervisor } from "./supervisor.js";
import { startMediaCleanup } from "./media-cleaner.js";
export function onGatewayConnected(bot, handler) {
    bot.on('ready', () => handler('ready'));
    bot.on('resumed', () => handler('resumed'));
}
export function createPlatformConnection(config, logger, paths) {
    let runtime;
    const requireRuntime = () => {
        if (runtime === undefined)
            throw new Error('平台连接尚未 wire');
        return runtime;
    };
    return {
        wire(deps, handlers) {
            if (runtime !== undefined)
                throw new Error('平台连接已 wire');
            const replyStore = new ReplyStore({ persistence: deps.replyPersistence, logger });
            const gatewaySession = createGatewaySession(config.appId, paths.gatewayDir);
            const userAgent = buildUserAgent();
            const bot = new QQBot({
                appId: config.appId,
                appSecret: config.appSecret,
                transport: 'websocket',
                baseUrl: process.env.QQBOT_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
                tokenBaseUrl: process.env.QQBOT_TOKEN_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
                userAgent,
                sessionPersistence: gatewaySession.persistence,
                logger,
            });
            logger.info(`QQBot SDK initialized (UA: ${userAgent})`);
            createReplyAwareBot(bot, replyStore);
            const chat = createPlatformPort(bot, { owner: config.access.owner });
            const mediaSender = createMediaSender(bot, config.access.owner);
            const outboundImages = new OutboundImages(bot, config.access.owner);
            setupMiddlewares({
                bot, config, logger, replyStore, mediaRoot: paths.mediaRoot,
                ...(deps.isSessionFeatureEnabled === undefined ? {} : { isSessionFeatureEnabled: deps.isSessionFeatureEnabled }),
            });
            const supervisor = createGatewaySupervisor({
                start: (signal) => bot.start(signal),
                logger,
            });
            let stopCleanup;
            let disposed = false;
            const clearCleanup = () => {
                stopCleanup?.();
                stopCleanup = undefined;
            };
            // 连上或恢复后现查命令；结果不缓存，设置页与平台读同一份事实。
            const syncPanels = async () => {
                try {
                    const results = await syncCommandPanels(bot.api, commandPanelCatalog(() => handlers.visibleCommands()), {
                        enabled: config.panel.enabled,
                        shown: config.panel.commands,
                        logger,
                    });
                    logger.info(`指令面板已同步: ${formatPanelSummary(results)}`);
                }
                catch (err) {
                    logger.warn(`qqterm: 指令面板同步失败: ${errorMessage(err)}`);
                }
            };
            const syncMenu = async () => {
                if (!config.menu.autoSync)
                    return;
                try {
                    const result = await syncCommandMenu(bot.api, handlers.visibleCommands(), logger);
                    logger.info(`自定义菜单已同步: ${result.count} 项`);
                }
                catch (err) {
                    logger.warn(`qqterm: 自定义菜单同步失败: ${errorMessage(err)}`);
                }
            };
            bot.on('message', async (mCtx) => {
                if (config.debug) {
                    logger.debug(`← message (post-middleware): ${JSON.stringify(mCtx.message, null, 2).slice(0, 500)}`);
                }
                await handlers.inbound(toInboundMessage(mCtx));
            });
            bot.on('interaction', async (_iCtx, event) => {
                if (!chat.isOwner(event.user_openid))
                    return;
                replyStore.recordEvent('c2c', event.user_openid, event.id);
                const raw = event.data?.resolved?.button_data;
                const matched = raw !== undefined && handlers.button(raw, event.user_openid);
                void bot.acknowledgeInteraction(event.id, matched ? 0 : 3).catch((err) => {
                    logger.warn(`qqterm: interaction ack failed: ${errorMessage(err)}`);
                });
            });
            bot.on('error', (err) => {
                logger.error(`bot error: ${errorMessage(err)}`);
            });
            bot.on('disconnected', (event) => {
                const detail = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ''}`;
                if (event.willReconnect) {
                    logger.warn(`Bot disconnected (${detail}), reconnecting...`);
                }
                else {
                    logger.error(`Bot disconnected permanently (${detail}), giving up`);
                }
            });
            onGatewayConnected(bot, (event) => {
                supervisor.markConnected();
                logger.info(`Bot ${event} appId=${config.appId}`);
                void syncPanels();
                void syncMenu();
            });
            runtime = {
                start() {
                    if (stopCleanup === undefined) {
                        stopCleanup = startMediaCleanup(paths.mediaRoot, config.media.ttlHours, logger);
                    }
                    supervisor.run();
                },
                stop: async () => {
                    clearCleanup();
                    await supervisor.stop();
                    if (disposed)
                        return;
                    disposed = true;
                    gatewaySession.flush();
                    replyStore.dispose();
                },
                refreshCommands: async () => {
                    await Promise.all([syncPanels(), syncMenu()]);
                },
            };
            return {
                chat,
                sendFile: async (path) => (await mediaSender.send(path)).outcome,
                sendImage: (bytes) => outboundImages.send(bytes),
            };
        },
        start() {
            requireRuntime().start();
        },
        stop() {
            return requireRuntime().stop();
        },
        refreshCommands() {
            return requireRuntime().refreshCommands();
        },
    };
}
//# sourceMappingURL=runtime.js.map