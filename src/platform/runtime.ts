import { QQBot } from '@tencent-connect/qqbot-nodejs';
import type { GatewayDisconnect, InteractionEvent, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import type { InboundMessage, SlashCommand } from '../features/index.ts';
import { createMediaSender, type MediaSenderLike } from './send-media.ts';
import { ReplyStore } from './reply-store.ts';
import type { ReplyPersistence } from './reply-persistence.ts';
import { createReplyAwareBot } from './reply-bot.ts';
import { createPlatformPort, type QQBotSender } from './platform-port.ts';
import { OutboundImages, type ImageSenderLike } from './outbound-images.ts';
import { setupMiddlewares } from './middleware-setup.ts';
import { createGatewaySession } from './gateway-session.ts';
import { toInboundMessage } from './inbound-adapter.ts';
import { formatPanelSummary, syncCommandPanels } from './command-panel.ts';
import { commandPanelCatalog } from './panel-catalog.ts';
import { syncCommandMenu } from './command-menu.ts';
import { buildUserAgent } from './user-agent.ts';
import { createGatewaySupervisor } from './supervisor.ts';
import { startMediaCleanup } from './media-cleaner.ts';

export interface PlatformHandlers {
  inbound(message: InboundMessage): Promise<void> | void;
  button(raw: string, clicker: string | undefined): boolean;
  /** 面板与菜单同步时现查的可用命令。 */
  visibleCommands(): readonly SlashCommand[];
}

/** 平台层的跨层依赖：构造时只带配置，连到宿主存储后再建 bot 与中间件。 */
export interface PlatformDeps {
  replyPersistence: ReplyPersistence;
  isSessionFeatureEnabled?: () => boolean;
}

/** 平台层供装配注入其他层的连接能力。 */
export interface PlatformPorts {
  readonly chat: ReturnType<typeof createPlatformPort>;
  readonly sendFile: (path: string) => Promise<'sent' | 'missing'>;
  readonly sendImage: (bytes: Uint8Array) => Promise<void>;
}

/** 平台连接根：只负责装配连接与生命周期，运行期动作收在层内。 */
export interface PlatformConnection {
  /** 注入持久化与处理器依赖；只允许调用一次。 */
  wire(deps: PlatformDeps, handlers: PlatformHandlers): PlatformPorts;
  /** 启动监督循环与媒体清理；立即返回，不等待连接。 */
  start(): void;
  stop(): Promise<void>;
  /** 命令表或会话开关变化后重新同步面板与菜单。 */
  refreshCommands(): Promise<void>;
}

export function onGatewayConnected(
  bot: Pick<QQBot, 'on'>,
  handler: (event: 'ready' | 'resumed') => void,
): void {
  bot.on('ready', () => handler('ready'));
  bot.on('resumed', () => handler('resumed'));
}

export function createPlatformConnection(
  config: QQTermConfig,
  logger: Logger,
  paths: { gatewayDir: string; mediaRoot: string },
): PlatformConnection {
  let runtime: { start(): void; stop(): Promise<void>; refreshCommands(): Promise<void> } | undefined;
  const requireRuntime = (): { start(): void; stop(): Promise<void>; refreshCommands(): Promise<void> } => {
    if (runtime === undefined) throw new Error('平台连接尚未 wire');
    return runtime;
  };

  return {

    wire(deps, handlers) {
      if (runtime !== undefined) throw new Error('平台连接已 wire');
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
      } as ConstructorParameters<typeof QQBot>[0]);
      logger.info(`QQBot SDK initialized (UA: ${userAgent})`);
      createReplyAwareBot(bot, replyStore);

      const chat = createPlatformPort(bot as unknown as QQBotSender, { owner: config.access.owner });
      const mediaSender = createMediaSender(bot as unknown as MediaSenderLike, config.access.owner);
      const outboundImages = new OutboundImages(bot as unknown as ImageSenderLike, config.access.owner);
      setupMiddlewares({
        bot, config, logger, replyStore, mediaRoot: paths.mediaRoot,
        ...(deps.isSessionFeatureEnabled === undefined ? {} : { isSessionFeatureEnabled: deps.isSessionFeatureEnabled }),
      });
      const supervisor = createGatewaySupervisor({
        start: (signal) => bot.start(signal),
        logger,
      });
      let stopCleanup: (() => void) | undefined;
      let disposed = false;
      const clearCleanup = () => {
        stopCleanup?.();
        stopCleanup = undefined;
      };
      // 连上或恢复后现查命令；结果不缓存，设置页与平台读同一份事实。
      const syncPanels = async (): Promise<void> => {
        try {
          const results = await syncCommandPanels(bot.api, commandPanelCatalog(() => handlers.visibleCommands()), {
            enabled: config.panel.enabled,
            shown: config.panel.commands,
            logger,
          });
          logger.info(`指令面板已同步: ${formatPanelSummary(results)}`);
        } catch (err) {
          logger.warn(`qqterm: 指令面板同步失败: ${errorMessage(err)}`);
        }
      };
      const syncMenu = async (): Promise<void> => {
        if (!config.menu.autoSync) return;
        try {
          const result = await syncCommandMenu(bot.api, handlers.visibleCommands(), logger);
          logger.info(`自定义菜单已同步: ${result.count} 项`);
        } catch (err) {
          logger.warn(`qqterm: 自定义菜单同步失败: ${errorMessage(err)}`);
        }
      };

      bot.on('message', async (mCtx: MiddlewareContext) => {
        if (config.debug) {
          logger.debug(`← message (post-middleware): ${JSON.stringify(mCtx.message, null, 2).slice(0, 500)}`);
        }
        await handlers.inbound(toInboundMessage(mCtx));
      });

      bot.on('interaction', async (_iCtx: unknown, event: InteractionEvent) => {
        if (!chat.isOwner(event.user_openid)) return;
        replyStore.recordEvent('c2c', event.user_openid, event.id);
        const raw = event.data?.resolved?.button_data;
        const matched = raw !== undefined && handlers.button(raw, event.user_openid);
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
          if (disposed) return;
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
        sendFile: async (path: string) => (await mediaSender.send(path)).outcome,
        sendImage: (bytes: Uint8Array) => outboundImages.send(bytes),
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
