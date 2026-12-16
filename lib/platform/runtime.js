/** 平台层组装入口：QQ SDK、被动回复、提问通道、入站翻译、连接事件与面板/菜单同步都收在这里。 */
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { errorMessage } from "../errors.js";
import { createMediaSender } from "../media/index.js";
import { ReplyStore, REPLY_WINDOW_MS } from "./reply-store.js";
import { createReplyAwareBot } from "./reply-bot.js";
import { createPlatformPort } from "./platform-port.js";
import { createAsk } from "./ask.js";
import { OutboundImages } from "./outbound-images.js";
import { setupMiddlewares } from "./middleware-setup.js";
import { createGatewaySession } from "./gateway-session.js";
import { toInboundMessage } from "./inbound-adapter.js";
import { formatPanelSummary, syncCommandPanels } from "./command-panel.js";
import { commandPanelCatalog } from "./panel-catalog.js";
import { syncCommandMenu } from "./command-menu.js";
import { buildUserAgent } from "../features/shared/utils.js";
export function onGatewayConnected(bot, handler) {
    bot.on('ready', () => handler('ready'));
    bot.on('resumed', () => handler('resumed'));
}
export function createPlatformRuntime(config, logger) {
    const replyStore = new ReplyStore({ appId: config.appId, logger });
    const gatewaySession = createGatewaySession(config.appId);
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
    setupMiddlewares({ bot, config, logger, replyStore });
    let ask;
    let inboundHandler;
    const connectedHandlers = [];
    let disconnectedHandler;
    bot.on('message', async (mCtx) => {
        if (config.debug) {
            logger.debug(`← message (post-middleware): ${JSON.stringify(mCtx.message, null, 2).slice(0, 500)}`);
        }
        if (inboundHandler === undefined)
            return;
        await inboundHandler(toInboundMessage(mCtx));
    });
    bot.on('interaction', async (_iCtx, event) => {
        if (!chat.isOwner(event.user_openid))
            return;
        replyStore.recordEvent('c2c', event.user_openid, event.id);
        const raw = event.data?.resolved?.button_data;
        const matched = raw !== undefined && (ask?.handleButton(raw, event.user_openid) ?? false);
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
            disconnectedHandler?.(detail);
        }
    });
    onGatewayConnected(bot, (event) => {
        for (const handler of connectedHandlers)
            handler(event);
    });
    return {
        chat,
        defaultTextTtlMs: REPLY_WINDOW_MS,
        sendFile: async (path) => (await mediaSender.send(path)).outcome,
        sendImage: (mediaType, bytes) => outboundImages.send(mediaType, bytes),
        bindAsk(sendCard, sendText) {
            const delivery = createAsk({
                sendCard: (markdown, keyboard, ttlMs) => sendCard(markdown, keyboard, ttlMs),
                sendText,
                logger,
                isOwner: (clicker) => chat.isOwner(clicker),
            });
            ask = delivery;
            return (request) => delivery.ask(request);
        },
        setInbound(handler) {
            inboundHandler = handler;
        },
        onConnected(handler) {
            connectedHandlers.push(handler);
        },
        onDisconnected(handler) {
            disconnectedHandler = handler;
        },
        start: (signal) => bot.start(signal),
        syncPanels(commands) {
            void (async () => {
                try {
                    const results = await syncCommandPanels(bot.api, commandPanelCatalog(commands), {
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
        syncMenu(commands) {
            if (!config.menu.autoSync)
                return;
            void (async () => {
                try {
                    const result = await syncCommandMenu(bot.api, commands, logger);
                    logger.info(`自定义菜单已同步: ${result.count} 项`);
                }
                catch (err) {
                    logger.warn(`qqterm: 自定义菜单同步失败: ${errorMessage(err)}`);
                }
            })();
        },
        dispose() {
            gatewaySession.flush();
            replyStore.dispose();
        },
    };
}
//# sourceMappingURL=runtime.js.map