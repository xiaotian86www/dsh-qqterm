/** 装配根：构造、wire 注入跨层依赖、启动；构造与 wire 不启动连接或定时器。 */
import type { Context } from '@deepseek-ai/cordis';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import {
  createPlatformConnection,
  REPLY_WINDOW_MS,
  type PlatformConnection,
  type PlatformRuntime,
} from '../platform/index.ts';
import { HostStateStore, ReplyIdsStore, SessionPrefsStore } from '../persistence/index.ts';
import {
  attachHostLifecycle,
  createHostAdapter,
  createPluginInstaller,
  createReloader,
  startUpdateCheck,
  type PluginInstallerHandle,
  type ReloaderHandle,
} from '../host/index.ts';
import { createShellPort } from '../shell/index.ts';
import { createOutbound, Outbox, type Outbound } from '../transport/index.ts';
import {
  createFeatureRuntime,
  createPluginResultPresenter,
  renderLifecycleNotice,
  type DshAgentRegistry,
  type FeatureRuntime,
  type HostPort,
  type ShellPort,
  type SlashCommand,
} from '../features/index.ts';

export interface BootstrapOptions {
  /** 命令表就绪（wire 注入完成、处理器就位后立即调用；设置页据此列出命令） */
  onCommandsReady?: (visibleCommands: () => readonly SlashCommand[]) => void;
  /** 装配根解析一次的 profile 目录；状态文件按它隔离 */
  profileDir?: string;
}

/** 退出通知必须在断开连接前发完，但网络异常时不能拖住宿主停止。 */
const STOP_NOTICE_TIMEOUT_MS = 3000;

/** 装配根句柄：持有所有长生命周期对象并决定停止顺序。 */
export class GatewayRoot {
  platform!: PlatformRuntime;
  readonly features: FeatureRuntime;

  private readonly config: QQTermConfig;
  private readonly agents: DshAgentRegistry;
  private readonly options: BootstrapOptions;
  private readonly sender: Outbound;
  private readonly connection: PlatformConnection;
  private readonly outbox: Outbox;
  private readonly reloader: ReloaderHandle;
  private readonly installer: PluginInstallerHandle;
  private readonly replyPersistence: ReplyIdsStore;
  private readonly hostState: HostStateStore;
  private readonly prefs: SessionPrefsStore;
  private readonly host: HostPort;
  private readonly shell: ShellPort;
  private readonly fallbackWorkspacePath: string;
  private readonly logger: Logger;
  private stopUpdateCheck: (() => void) | undefined;
  private connected = false;
  private startAnnounced = false;
  private wired = false;
  private stopped = false;

  constructor(
    ctx: Context,
    agents: DshAgentRegistry,
    config: QQTermConfig,
    logger: Logger,
    options: BootstrapOptions,
  ) {
    this.config = config;
    this.agents = agents;
    this.options = options;
    this.logger = logger;
    const pluginHome = resolve(homedir(), '.dsh-qqterm');
    const mediaRoot = resolve(pluginHome, 'media');
    this.fallbackWorkspacePath = resolve(pluginHome, 'workspace');
    this.host = createHostAdapter(ctx, logger);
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
    this.outbox = new Outbox({ logger });
    this.sender = createOutbound(logger);
    this.reloader = createReloader(ctx, logger);
    this.installer = createPluginInstaller(ctx, logger);
    this.shell = createShellPort(config);
    this.features = createFeatureRuntime(config, logger);
  }

  /** 注入跨层依赖并接好处理器；只允许调用一次。 */
  wire(): void {
    if (this.wired) throw new Error('网关已 wire');
    this.wired = true;
    const { config, connection, outbox, sender, reloader, installer, features, logger } = this;
    connection.wire({ replyPersistence: this.replyPersistence });
    outbox.wire({ classify: connection.chat.classify });
    sender.wire({
      chat: connection.chat,
      outbox,
      sendFile: connection.sendFile,
      sendImage: connection.sendImage,
      isOwner: connection.chat.isOwner,
    });
    const presenter = createPluginResultPresenter(sender.port);
    reloader.wire({ store: this.hostState, present: presenter.reload });
    installer.wire({ store: this.hostState, present: presenter.pluginOp });
    features.wire({
      agents: this.agents,
      host: this.host,
      outbound: sender.port,
      shell: this.shell,
      reloader,
      installer,
      prefs: this.prefs,
      fallbackWorkspacePath: this.fallbackWorkspacePath,
    });
    features.install();
    const visibleCommands = (): readonly SlashCommand[] => this.features.visibleCommands();
    this.options.onCommandsReady?.(visibleCommands);

    // 处理器在连接启动前一次交给平台根；装配完成后不再回填。
    this.platform = connection.attach({
      inbound: async (message) => {
        void sender.control.flush();
        await features.inbound.message(message);
      },
      button: (raw, clicker) => sender.control.handleButton(raw, clicker),
      connected: (event) => {
        logger.info(`Bot ${event} appId=${config.appId}`);
        this.connected = true;
        void sender.control.flush();
        // 热重载后的新实例以 resumed 首次接上，也要算作一次启动
        if (!this.startAnnounced) {
          this.startAnnounced = true;
          sender.port.text(renderLifecycleNotice('started'));
        }
        features.restoreCurrentSession();
        void reloader.announce().catch((err: unknown) => {
          logger.warn(`热重载结果播报失败: ${errorMessage(err)}`);
        });
        void installer.announce().catch((err: unknown) => {
          logger.warn(`插件操作结果播报失败: ${errorMessage(err)}`);
        });
        this.platform.syncPanels(visibleCommands);
        this.platform.syncMenu(visibleCommands);
      },
      disconnected: () => {
        this.connected = false;
        sender.control.drop();
        features.releaseAll('gateway');
      },
    });

    outbox.onChannelBroken((reason: string) => {
      sender.control.drop();
      features.releaseAll(`auth: ${reason}`);
    });
  }

  start(): void {
    if (!this.wired) throw new Error('网关尚未 wire');
    this.logger.info('Starting bot');
    this.platform.start();
    this.stopUpdateCheck = startUpdateCheck(this.installer, this.logger);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.logger.info('Shutting down');
    this.stopUpdateCheck?.();
    await this.announceStopped();
    await this.platform.stop();
    await this.features.disposeAll();
    this.sender.control.dispose();
    this.sender.control.drop();
    this.platform.dispose();
  }

  private async announceStopped(): Promise<void> {
    if (!this.connected) return;
    this.connected = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.sender.control.text(renderLifecycleNotice('stopped')),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, STOP_NOTICE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      this.logger.warn(`退出通知发送失败: ${errorMessage(err)}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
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
  root.wire();
  attachHostLifecycle(ctx, {
    name: 'qqterm.lifecycle',
    onStart: () => root.start(),
    onStop: () => root.stop(),
  });
}
