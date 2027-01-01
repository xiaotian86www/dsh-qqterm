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
} from '../platform/index.ts';
import { HostStateStore, ReplyIdsStore, SessionPrefsStore } from '../persistence/index.ts';
import {
  attachHostLifecycle,
  createHostAdapter,
  createPluginInstaller,
  type PluginInstallerHandle,
} from '../host/index.ts';
import { createShellPort } from '../shell/index.ts';
import { createOutbound, type Outbound } from '../transport/index.ts';
import {
  createFeatureRuntime,
  createPluginResultPresenter,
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

/** 装配根句柄：持有所有长生命周期对象并决定停止顺序。 */
export class GatewayRoot {
  private readonly agents: DshAgentRegistry;
  private readonly options: BootstrapOptions;
  private readonly sender: Outbound;
  private readonly connection: PlatformConnection;
  private readonly installer: PluginInstallerHandle;
  private readonly features: FeatureRuntime;
  private readonly replyPersistence: ReplyIdsStore;
  private readonly hostState: HostStateStore;
  private readonly prefs: SessionPrefsStore;
  private readonly host: HostPort;
  private readonly shell: ShellPort;
  private readonly fallbackWorkspacePath: string;
  private readonly logger: Logger;
  private wired = false;
  private stopped = false;

  constructor(
    ctx: Context,
    agents: DshAgentRegistry,
    config: QQTermConfig,
    logger: Logger,
    options: BootstrapOptions,
  ) {
    this.options = options;
    this.logger = logger;
    const pluginHome = resolve(homedir(), '.dsh-qqterm');
    const mediaRoot = resolve(pluginHome, 'media');
    this.fallbackWorkspacePath = resolve(pluginHome, 'workspace');
    this.host = createHostAdapter(ctx, logger);
    this.agents = this.host.agents?.() ?? agents;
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
    this.sender = createOutbound(logger);
    this.installer = createPluginInstaller(ctx, logger);
    this.shell = createShellPort(config);
    this.features = createFeatureRuntime(config, logger);
  }

  /** 注入跨层依赖并接好处理器；只允许调用一次。 */
  wire(): void {
    if (this.wired) throw new Error('网关已 wire');
    this.wired = true;
    const { connection, sender, installer, features, logger } = this;
    let outbound!: ReturnType<Outbound['wire']>;
    let feature!: ReturnType<FeatureRuntime['wire']>;
    const platform = connection.wire({
      replyPersistence: this.replyPersistence,
      isSessionFeatureEnabled: () => features.isSessionFeatureEnabled(),
    }, {
      inbound: async (message) => {
        await feature.inbound.message(message);
      },
      button: (raw, clicker) => outbound.button(raw, clicker),
      visibleCommands: () => feature.visibleCommands(),
    });
    outbound = sender.wire({
      chat: platform.chat,
      classify: platform.chat.classify,
      sendFile: platform.sendFile,
      sendImage: platform.sendImage,
      isOwner: platform.chat.isOwner,
      onChannelBroken: (reason: string) => {
        logger.warn(`通道失效，停止网关: ${reason}`);
        void this.stop().catch((err: unknown) => {
          logger.warn(`通道失效后的停止失败: ${errorMessage(err)}`);
        });
      },
    });
    const presenter = createPluginResultPresenter(outbound.port);
    const plugin = installer.wire({ store: this.hostState, present: presenter.pluginOp });
    feature = features.wire({
      agents: this.agents,
      host: this.host,
      outbound: outbound.port,
      shell: this.shell,
      installer: plugin,
      prefs: this.prefs,
      fallbackWorkspacePath: this.fallbackWorkspacePath,
      refreshCommands: () => connection.refreshCommands(),
    });
    this.options.onCommandsReady?.(feature.visibleCommands);
  }

  start(): void {
    if (!this.wired) throw new Error('网关尚未 wire');
    this.logger.info('Starting bot');
    this.connection.start();
    this.installer.start();
    this.features.start();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.logger.info('Shutting down');
    await this.features.stop();
    this.installer.stop();
    await this.sender.stop();
    await this.connection.stop();
  }

  isSessionFeatureEnabled(): boolean {
    return this.features.isSessionFeatureEnabled();
  }

  /** Web 设置与 QQ 命令改同一状态；保存后立即同步 QQ 菜单与面板。 */
  async setSessionFeatureEnabled(enabled: boolean): Promise<void> {
    this.features.setSessionFeatureEnabled(enabled);
    await this.connection.refreshCommands();
  }
}

export async function bootstrapGateway(
  ctx: Context,
  agents: DshAgentRegistry,
  config: QQTermConfig,
  logger: Logger,
  options: BootstrapOptions = {},
): Promise<GatewayRoot> {
  const root = new GatewayRoot(ctx, agents, config, logger, options);
  root.wire();
  attachHostLifecycle(ctx, {
    name: 'qqterm.lifecycle',
    onStart: () => root.start(),
    onStop: () => root.stop(),
  });
  return root;
}
