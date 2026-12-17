/** 装配根：网关对象只在这里构造、互相注入并交给生命周期；装配后不再回填可变引用。 */
import type { Context } from '@deepseek-ai/cordis';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import {
  createPlatformConnection,
  REPLY_WINDOW_MS,
  type PlatformRuntime,
} from '../platform/index.ts';
import { HostStateStore, ReplyIdsStore, SessionPrefsStore } from '../persistence/index.ts';
import {
  attachHostLifecycle,
  createHostAdapter,
  createPluginInstaller,
  createReloader,
  startUpdateCheck,
  type PluginInstaller,
  type Reloader,
} from '../host/index.ts';
import type { HostPort } from '../features/host-port.ts';
import { createShellPort } from '../shell/index.ts';
import { createOutbound, Outbox, type Outbound } from '../transport/index.ts';
import {
  createFeatureRuntime,
  type DshAgentRegistry,
  type FeatureRuntime,
  type OutboundPort,
  type SlashCommand,
} from '../features/index.ts';

/** 网关组装期间可注入的回调 */
export interface BootstrapOptions {
  /** 命令表就绪（setupMiddlewares 返回后立即调用；设置页据此列出命令） */
  onCommandsReady?: (commands: readonly SlashCommand[]) => void;
  /** 装配根解析一次的 profile 目录；状态文件按它隔离 */
  profileDir?: string;
}

/** 装配根的显式句柄：所有长生命周期对象都由它持有，停止顺序也由它决定。 */
export class GatewayRoot {
  readonly platform: PlatformRuntime;
  readonly features: FeatureRuntime;

  private readonly sender: Outbound;
  private readonly stopUpdateCheck: () => void;
  private readonly logger: Logger;
  private stopped = false;

  constructor(
    ctx: Context,
    agents: DshAgentRegistry,
    config: QQTermConfig,
    logger: Logger,
    options: BootstrapOptions,
  ) {
    this.logger = logger;
    const pluginHome = resolve(homedir(), '.dsh-qqterm');
    const mediaRoot = resolve(pluginHome, 'media');
    const host: HostPort = createHostAdapter(ctx, logger);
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

    const sendText: OutboundPort['text'] = (body, ttlMs = connection.defaultTextTtlMs) => {
      sender.port.text(body, ttlMs);
    };
    const reloader: Reloader = createReloader(ctx, logger, { store: hostState, notify: sendText });
    const installer: PluginInstaller = createPluginInstaller(ctx, logger, { store: hostState, notify: sendText });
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
        void reloader.announce().catch((err: unknown) => {
          logger.warn(`热重载结果播报失败: ${errorMessage(err)}`);
        });
        void installer.announce().catch((err: unknown) => {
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

    outbox.onChannelBroken((reason: string) => {
      sender.control.drop();
      features.releaseAll(`auth: ${reason}`);
    });

    this.stopUpdateCheck = startUpdateCheck(installer, logger);
  }

  start(): void {
    this.logger.info('Starting bot');
    this.platform.run();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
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

export async function bootstrapGateway(
  ctx: Context,
  agents: DshAgentRegistry,
  config: QQTermConfig,
  logger: Logger,
  options: BootstrapOptions = {},
): Promise<void> {
  const root = new GatewayRoot(ctx, agents, config, logger, options);
  attachHostLifecycle(ctx, {
    name: 'qqterm.lifecycle',
    onStart: () => root.start(),
    onStop: () => root.stop(),
  });
}
