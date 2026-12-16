/** 平台层组装入口：QQ SDK、被动回复、提问通道、入站翻译、连接事件与面板/菜单同步都收在这里。 */
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import type { GatewayDisconnect, InteractionEvent, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import type { DropReason, InboundMessage, OutboundPort } from '../features/ports.ts';
import type { SlashCommand } from '../features/commands/types.ts';
import { createMediaSender, type MediaSenderLike } from '../media/index.ts';
import { ReplyStore, REPLY_WINDOW_MS } from './reply-store.ts';
import { createReplyAwareBot } from './reply-bot.ts';
import { createPlatformPort, type QQBotSender } from './platform-port.ts';
import { createAsk, type AskDelivery } from './ask.ts';
import { OutboundImages, type ImageSenderLike } from './outbound-images.ts';
import { setupMiddlewares } from './middleware-setup.ts';
import { createGatewaySession } from './gateway-session.ts';
import { toInboundMessage } from './inbound-adapter.ts';
import { formatPanelSummary, syncCommandPanels } from './command-panel.ts';
import { commandPanelCatalog } from './panel-catalog.ts';
import { syncCommandMenu } from './command-menu.ts';
import { buildUserAgent } from '../features/shared/utils.ts';

export type PlatformCardSender = (
  markdown: string,
  keyboard: unknown,
  ttlMs?: number,
) => Promise<DropReason | undefined>;

export interface PlatformRuntime {
  readonly chat: ReturnType<typeof createPlatformPort>;
  readonly defaultTextTtlMs: number;
  readonly sendFile: (path: string) => Promise<'sent' | 'missing'>;
  readonly sendImage: (mediaType: string, bytes: Uint8Array) => Promise<void>;
  bindAsk(sendCard: PlatformCardSender, sendText: (markdown: string) => void): OutboundPort['ask'];
  setInbound(handler: (message: InboundMessage) => Promise<void> | void): void;
  onConnected(handler: (event: 'ready' | 'resumed') => void): void;
  /** 永久断线时回调；重连中的断线由平台层自己记录。 */
  onDisconnected(handler: (detail: string) => void): void;
  start(signal: AbortSignal): Promise<void>;
  syncPanels(commands: readonly SlashCommand[]): void;
  syncMenu(commands: readonly SlashCommand[]): void;
  dispose(): void;
}

export function onGatewayConnected(
  bot: Pick<QQBot, 'on'>,
  handler: (event: 'ready' | 'resumed') => void,
): void {
  bot.on('ready', () => handler('ready'));
  bot.on('resumed', () => handler('resumed'));
}

export function createPlatformRuntime(config: QQTermConfig, logger: Logger): PlatformRuntime {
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
  } as ConstructorParameters<typeof QQBot>[0]);
  logger.info(`QQBot SDK initialized (UA: ${userAgent})`);
  createReplyAwareBot(bot, replyStore);

  const chat = createPlatformPort(bot as unknown as QQBotSender, { owner: config.access.owner });
  const mediaSender = createMediaSender(bot as unknown as MediaSenderLike, config.access.owner);
  const outboundImages = new OutboundImages(bot as unknown as ImageSenderLike, config.access.owner);
  setupMiddlewares({ bot, config, logger, replyStore });

  let ask: AskDelivery | undefined;
  let inboundHandler: ((message: InboundMessage) => Promise<void> | void) | undefined;
  const connectedHandlers: Array<(event: 'ready' | 'resumed') => void> = [];
  let disconnectedHandler: ((detail: string) => void) | undefined;

  bot.on('message', async (mCtx: MiddlewareContext) => {
    if (config.debug) {
      logger.debug(`← message (post-middleware): ${JSON.stringify(mCtx.message, null, 2).slice(0, 500)}`);
    }
    if (inboundHandler === undefined) return;
    await inboundHandler(toInboundMessage(mCtx));
  });

  bot.on('interaction', async (_iCtx: unknown, event: InteractionEvent) => {
    if (!chat.isOwner(event.user_openid)) return;
    replyStore.recordEvent('c2c', event.user_openid, event.id);
    const raw = event.data?.resolved?.button_data;
    const matched = raw !== undefined && (ask?.handleButton(raw, event.user_openid) ?? false);
    void bot.acknowledgeInteraction(event.id, matched ? 0 : 3).catch((err: unknown) => {
      logger.warn(`qqterm: interaction ack failed: ${errorMessage(err)}`);
    });
  });

  bot.on('error', (err: unknown) => {
    logger.error(`bot error: ${errorMessage(err)}`);
  });

  bot.on('disconnected', (event: GatewayDisconnect) => {
    const detail = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ''}`;
    if (event.willReconnect) {
      logger.warn(`Bot disconnected (${detail}), reconnecting...`);
    } else {
      logger.error(`Bot disconnected permanently (${detail}), giving up`);
      disconnectedHandler?.(detail);
    }
  });

  onGatewayConnected(bot, (event) => {
    for (const handler of connectedHandlers) handler(event);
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
        } catch (err) {
          logger.warn(`qqterm: 指令面板同步失败: ${errorMessage(err)}`);
        }
      })();
    },
    syncMenu(commands) {
      if (!config.menu.autoSync) return;
      void (async () => {
        try {
          const result = await syncCommandMenu(bot.api, commands, logger);
          logger.info(`自定义菜单已同步: ${result.count} 项`);
        } catch (err) {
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
