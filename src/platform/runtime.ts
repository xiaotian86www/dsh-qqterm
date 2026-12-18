/** 平台层组装入口：QQ SDK、被动回复、提问通道、入站翻译、连接监督、媒体清理与面板/菜单同步都收在这里。 */
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import type { GatewayDisconnect, InteractionEvent, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import type { InboundMessage } from '../features/ports.ts';
import type { SlashCommand } from '../features/commands/types.ts';
import { createMediaSender, type MediaSenderLike } from './send-media.ts';
import { ReplyStore, REPLY_WINDOW_MS } from './reply-store.ts';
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
import { createGatewaySupervisor, type GatewayStatus } from './supervisor.ts';
import { startMediaCleanup } from './media-cleaner.ts';

export interface PlatformHandlers {
  inbound(message: InboundMessage): Promise<void> | void;
  button(raw: string, clicker: string | undefined): boolean;
  connected(event: 'ready' | 'resumed'): void;
  disconnected(detail: string): void;
}

/** 平台层的跨层依赖：构造时只带配置，连到宿主存储后再建 bot 与中间件。 */
export interface PlatformDeps {
  replyPersistence: ReplyPersistence;
}

/** 连接所提供的能力：构造投递层只需要这些，不需要等业务处理器就位。 */
export interface PlatformConnection {
  readonly chat: ReturnType<typeof createPlatformPort>;
  readonly defaultTextTtlMs: number;
  readonly sendFile: (path: string) => Promise<'sent' | 'missing'>;
  readonly sendImage: (bytes: Uint8Array) => Promise<void>;
  /** 注入持久化依赖；只允许调用一次。 */
  wire(deps: PlatformDeps): void;
  /** 处理器在连接启动前一次注入，缺一个就不生成可启动的平台根。 */
  attach(handlers: PlatformHandlers): PlatformRuntime;
}

export interface PlatformRuntime {
  /** 启动监督循环（失败退避重试、READY 超时重来）并开始媒体清理；立即返回。 */
  start(): void;
  stop(): Promise<void>;
  status(): GatewayStatus;
  /** 传入功能层的可见命令获取函数，同步时再取，不缓存结果 */
  syncPanels(visibleCommands: () => readonly SlashCommand[]): void;
  syncMenu(visibleCommands: () => readonly SlashCommand[]): void;
  dispose(): void;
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
  interface Bound {
    bot: QQBot;
    chat: ReturnType<typeof createPlatformPort>;
    replyStore: ReplyStore;
    mediaSender: ReturnType<typeof createMediaSender>;
    outboundImages: OutboundImages;
    gatewaySession: ReturnType<typeof createGatewaySession>;
  }
  let bound: Bound | undefined;
  const requireBound = (): Bound => {
    if (bound === undefined) throw new Error('平台连接尚未 wire');
    return bound;
  };

  return {
    get chat() { return requireBound().chat; },
    get defaultTextTtlMs() { return REPLY_WINDOW_MS; },
    get sendFile() { return async (path: string) => (await requireBound().mediaSender.send(path)).outcome; },
    get sendImage() { return (bytes: Uint8Array) => requireBound().outboundImages.send(bytes); },

    wire(deps) {
      if (bound !== undefined) throw new Error('平台连接已 wire');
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
      setupMiddlewares({ bot, config, logger, replyStore, mediaRoot: paths.mediaRoot });
      bound = { bot, chat, replyStore, mediaSender, outboundImages, gatewaySession };
    },

    attach(handlers) {
      const { bot, chat, replyStore, gatewaySession } = requireBound();
      const supervisor = createGatewaySupervisor({
        start: (signal) => bot.start(signal),
        logger,
      });
      let stopCleanup: (() => void) | undefined;
      const clearCleanup = () => {
        stopCleanup?.();
        stopCleanup = undefined;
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
            } catch (err) {
              logger.warn(`qqterm: 指令面板同步失败: ${errorMessage(err)}`);
            }
          })();
        },
        syncMenu(visibleCommands) {
          if (!config.menu.autoSync) return;
          void (async () => {
            try {
              const result = await syncCommandMenu(bot.api, visibleCommands(), logger);
              logger.info(`自定义菜单已同步: ${result.count} 项`);
            } catch (err) {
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
