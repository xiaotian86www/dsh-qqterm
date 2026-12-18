/** 平台层组装入口：QQ SDK、被动回复、提问通道、入站翻译、连接监督、媒体清理与面板/菜单同步都收在这里。 */
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { errorMessage } from "../errors.js";
import { createMediaSender } from "./send-media.js";
import { ReplyStore, REPLY_WINDOW_MS } from "./reply-store.js";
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
    let bound;
    const requireBound = () => {
        if (bound === undefined)
            throw new Error('平台连接尚未 wire');
        return bound;
    };
    return {
        get chat() { return requireBound().chat; },
        get defaultTextTtlMs() { return REPLY_WINDOW_MS; },
        get sendFile() { return async (path) => (await requireBound().mediaSender.send(path)).outcome; },
        get sendImage() { return (bytes) => requireBound().outboundImages.send(bytes); },
        wire(deps) {
            if (bound !== undefined)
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
            setupMiddlewares({ bot, config, logger, replyStore, mediaRoot: paths.mediaRoot });
            bound = { bot, chat, replyStore, mediaSender, outboundImages, gatewaySession };
        },
        attach(handlers) {
            const { bot, chat, replyStore, gatewaySession } = requireBound();
            const supervisor = createGatewaySupervisor({
                start: (signal) => bot.start(signal),
                logger,
            });
            let stopCleanup;
            const clearCleanup = () => {
                stopCleanup?.();
                stopCleanup = undefined;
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
                    handlers.disconnected(detail);
                }
            });
            onGatewayConnected(bot, (event) => {
                supervisor.markConnected();
                handlers.connected(event);
            });
            return {
                start() {
                    if (stopCleanup === undefined) {
                        stopCleanup = startMediaCleanup(paths.mediaRoot, config.media.ttlHours, logger);
                    }
                    supervisor.run();
                },
                stop: async () => {
                    clearCleanup();
                    await supervisor.stop();
                },
                status: () => supervisor.status(),
                syncPanels(visibleCommands) {
                    void (async () => {
                        try {
                            const results = await syncCommandPanels(bot.api, commandPanelCatalog(visibleCommands), {
                                enabled: config.panel.enabled,
                                shown: config.panel.commands,
                                logger,
                            });
                            logger.info(`指令面板已同步: ${formatPanelSummary(results)}`);
                        }
                        catch (err) {
                            logger.warn(`qqterm: 指令面板同步失败: ${errorMessage(err)}`);
                        }
                    })();
                },
                syncMenu(visibleCommands) {
                    if (!config.menu.autoSync)
                        return;
                    void (async () => {
                        try {
                            const result = await syncCommandMenu(bot.api, visibleCommands(), logger);
                            logger.info(`自定义菜单已同步: ${result.count} 项`);
                        }
                        catch (err) {
                            logger.warn(`qqterm: 自定义菜单同步失败: ${errorMessage(err)}`);
                        }
                    })();
                },
                dispose() {
                    clearCleanup();
                    gatewaySession.flush();
                    replyStore.dispose();
                },
            };
        },
    };
}
//# sourceMappingURL=runtime.js.map