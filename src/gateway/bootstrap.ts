/**
 * 网关组装 — 创建 bot、编排中间件、注册事件、出站、生命周期
 *
 * 将 QQ 消息平台作为 dsh 前端协议驱动：入站消息 → InboundPort → dsh agent，
 * dsh session/event → 功能层出站路由 → QQ 出站。
 */
import type { Context } from '@deepseek-ai/cordis';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import type { GatewayDisconnect, InteractionEvent, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { SessionManager, type DshAgentRegistry } from '../features/session/index.ts';
import { createHostAdapter } from '../host/adapter.ts';
import { ModelResolver } from '../model/model-resolver.ts';
import { createOutboundRouter, sessionViewOf } from '../features/outbound.ts';
import { ReplyStore, REPLY_WINDOW_MS } from '../transport/reply-store.ts';
import { createReplyAwareBot } from '../transport/reply-bot.ts';
import { createOutbound, type Outbound } from '../transport/send.ts';
import type { OutboundPort } from '../features/ports.ts';
import { createSessionPresenter } from '../features/session-source.ts';
import { Outbox } from '../transport/outbox.ts';
import { QuestionChannel } from '../features/question-channel.ts';
import { ApprovalChannel, type ApprovalChannelContext } from '../features/approval-channel.ts';
import { RetryChannel } from '../features/retry-channel.ts';
import { SessionConfirmChannel } from '../features/session-confirm.ts';
import { createAsk } from '../transport/ask.ts';
import { createPlatformPort, type QQBotSender } from '../transport/platform-port.ts';
import { createSessionInbound } from '../features/session/inbound.ts';
import { toInboundMessage } from './inbound-adapter.ts';
import { buildUserAgent, outsideHmrTransaction, shortSessionId } from '../features/shared/index.ts';
import { commandLink } from '../features/shared/inline.ts';
import type { QQTermConfig } from '../config.ts';
import type { SlashCommand } from '../features/commands/types.ts';
import type { Logger } from '../types.ts';
import { setupMiddlewares } from './middleware-setup.ts';
import { buildCommandList } from '../features/commands/index.ts';
import { createShellPort } from '../shell/local-shell.ts';
import { createGatewaySession } from './gateway-session.ts';
import { createGatewaySupervisor } from './supervisor.ts';
import { startMediaCleanup } from '../media/media-cleaner.ts';
import { createMediaSender, type MediaSenderLike } from '../media/send-media.ts';
import { OutboundImages, type ImageSenderLike } from '../transport/outbound-images.ts';
import { createEventImagePreparer, type AttachmentReaderLike } from './image-source.ts';
import { DeliverablesDeliverer } from '../features/deliverables.ts';
import { formatPanelSummary, syncCommandPanels } from '../features/command-panel.ts';
import { commandPanelCatalog } from '../features/commands/panel-catalog.ts';
import { syncCommandMenu } from '../features/command-menu.ts';
import { createReloader } from '../reload/index.ts';
import { createPluginInstaller } from '../plugins/index.ts';
import { startUpdateCheck } from '../plugins/updater.ts';
import { errorMessage } from '../features/shared/utils.ts';

/**
 * 网关「连接可用」回调：全新握手发 ready，续传（热重载 / 断线重连）只发 resumed，
 * 不会再补一条 ready。恢复流程必须挂在这两种信号上，否则重载后的新实例既不补发
 * 上一轮结果，也不会接回上次的会话。
 */
export function onGatewayConnected(
  bot: Pick<QQBot, 'on'>,
  handler: (event: 'ready' | 'resumed') => void,
): void {
  bot.on('ready', () => handler('ready'));
  bot.on('resumed', () => handler('resumed'));
}

/** 网关组装期间可注入的回调 */
export interface BootstrapOptions {
  /** 命令表就绪（setupMiddlewares 返回后立即调用；设置页据此列出命令） */
  onCommandsReady?: (commands: readonly SlashCommand[]) => void;
}

export async function bootstrapGateway(
  ctx: Context,
  agents: DshAgentRegistry,
  config: QQTermConfig,
  logger: Logger,
  options: BootstrapOptions = {},
): Promise<void> {
  const hostPort = createHostAdapter(ctx, logger);
  const modelResolver = new ModelResolver(hostPort, logger);
  const manager = new SessionManager(hostPort, modelResolver, agents, config, logger);
  // 被动回复凭证：msg_id 与用量落盘，重启/热重载后仍能走被动回复
  const replyStore = new ReplyStore({ appId: config.appId, logger });
  // ── 初始化 QQ Bot SDK ──
  const userAgent = buildUserAgent();
  // 会话票据落盘：重载窗口里漏收的事件靠 RESUME 补发（见 gateway-session.ts）
  const gatewaySession = createGatewaySession(config.appId);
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
  // 所有发送方法统一接管被动回复凭证
  createReplyAwareBot(bot, replyStore);

  // SDK 的 start() 一次失败就结束，不会自己再 start。没有这层监督，一次 token
  // 抖动或握手失败就会让 QQ 通道静默到宿主重启（入站也走同一条 WebSocket）。
  const gateway = createGatewaySupervisor({
    start: (signal) => bot.start(signal),
    logger,
  });

  // ── 发送端口 ──
  // 所有「发到 QQ 的文本」都走它：分片、网络类重试、非当前会话署名、失败入队都在
  // 这里。先于中间件链创建：未知指令兜底、入站兜底、重载/插件公告都要用它，
  // 否则每条路径各写一份裸发送，失败处理就会慢慢长歪。
  const senderHolder: { current?: Outbound } = {};
  const outbox = new Outbox({
    logger,
    // 鉴权失败 = 整条渠道没了：丢掉积压，释放全部持有（会话仍在宿主里跑）
    onChannelBroken: (reason: string) => {
      senderHolder.current?.drop();
      manager.releaseAll(`auth: ${reason}`);
    },
  });
  const chat = createPlatformPort(bot as unknown as QQBotSender, { owner: config.access.owner });

  // ── 附件发送适配器 ──
  // SDK 文件发送不支持 event_id，装饰器已按 msg_only 处理，这里直接复用实例。
  const mediaSender = createMediaSender(bot as unknown as MediaSenderLike, config.access.owner);

  // 助手消息里的 image 内容块 → QQ 图片（宿主在这里把附件读成字节）
  const outboundImages = new OutboundImages(bot as unknown as ImageSenderLike, config.access.owner);
  const prepareEvent = createEventImagePreparer(
    (ctx as unknown as { attachments?: AttachmentReaderLike }).attachments,
    logger,
  );

  // 非当前会话的署名与尾部动作由功能层在调用出站端口之前拼好
  const present = createSessionPresenter(sessionViewOf(manager));
  const sender: Outbound = createOutbound({
    chat,
    logger,
    outbox,
    sendFile: async (path) => (await mediaSender.send(path)).outcome,
    sendImage: (mediaType, bytes) => outboundImages.send(mediaType, bytes),
  });
  senderHolder.current = sender;
  // 只有一句话、没有会话归属的路径（命令回复、入站兜底、公告）：不署名，进统一队列。
  const sendText: OutboundPort['text'] = (body, ttlMs = REPLY_WINDOW_MS) => {
    sender.text(body, ttlMs);
  };
  // 卡片的请求 id、点击配对、超时与终态都在投递层；功能层只拿本次提问的句柄。
  const ask = createAsk({
    sendCard: (markdown, keyboard, ttlMs) => sender.card(markdown, keyboard, ttlMs),
    sendText: (body) => sendText(body),
    logger,
    isOwner: (clicker) => chat.isOwner(clicker),
  });
  // 功能层看到的出站是同一个端口：正文、文件、图片与提问都从这里过。
  // 命令回复、入站兜底与公告用同一个 sendText，不另建一条发送路径。
  const outboundPort: OutboundPort = {
    text: sendText,
    file: (path) => {
      void sender.file(path);
    },
    image: (mediaType, bytes) => {
      void sender.image(mediaType, bytes);
    },
    ask: (request) => ask.ask(request),
  };

  // 热重载能力：hmr 是可选服务，profile 未启用时命令只提示、不做任何事
  const reloader = createReloader(ctx, logger, { notify: sendText });
  // 插件安装能力：pluginManager 由宿主提供（web / desktop / CLI profile 都有）
  const installer = createPluginInstaller(ctx, logger, { notify: sendText });

  // ── 出站：dsh session/event → QQ 消息 ──
  // 交付物投递：present 声明的文件在轮末发送到当前会话（outbound 路由触发）
  // 非当前会话的来源头 + 尾部链接行由发送端口统一加，这里不再重复
  const deliverablesDeliverer = new DeliverablesDeliverer(sender, config, logger, present);

  // 先于中间件链创建：`/pull` 的重发要复用这条链，命令表构造时需要
  const outbound = createOutboundRouter(
    manager,
    sender,
    config,
    logger,
    deliverablesDeliverer,
    present,
  );
  // 功能层自己注册宿主回调；装配处只把订阅入口交进来。
  outbound.install(hostPort, prepareEvent);

  // 命令表由功能层构造：入站分发、指令面板与菜单共用同一份。
  const commands = buildCommandList({
    manager,
    logger,
    reloader,
    installer,
    replay: outbound,
    sendText,
    sendFile: (path) => outboundPort.file(path),
    shell: createShellPort(config),
    gitSummaryMaxFiles: config.gitSummary.maxFiles,
  });
  // 入站由功能层统一分流：命令 / 回答 / 未知指令 / 普通提示词。
  const inbound = createSessionInbound({
    manager,
    logger,
    sendText,
    commands,
    maxQueue: config.maxQueue,
  });
  options.onCommandsReady?.(commands);

  // ── 中间件链 ──
  setupMiddlewares({ bot, config, logger, replyStore });

  // ── 入站：经过中间件链后的消息交给 dsh agent ──
  bot.on('message', async (mCtx: MiddlewareContext) => {
    const msg = mCtx.message;
    if (config.debug) {
      logger.debug(`← message (post-middleware): ${JSON.stringify(msg, null, 2).slice(0, 500)}`);
    }
    // 能收到消息就说明通道通了：先把上次没发出去的补发掉，再处理这一条
    void sender.flush();
    await inbound.message(toInboundMessage(mCtx));
  });

  // ── 问答通道（ask_user_question → QQ 文本 + 按钮） ──
  const questionChannel = new QuestionChannel(manager, outboundPort, outboundPort, config, logger, present);
  manager.questionChannel = questionChannel;
  questionChannel.install(ctx);

  // ── 审批通道（approval/request → QQ 两按钮审批） ──
  const approvalChannel = new ApprovalChannel(manager, outboundPort, logger, present);
  manager.approvalChannel = approvalChannel;
  approvalChannel.install(ctx as unknown as ApprovalChannelContext);

  // ── 重发通道（轮次失败 → 「重发 / 放弃」卡片） ──
  // 不 install：它不订阅宿主事件，只被 outbound 的失败告知与 interaction 分发调用
  manager.retryChannel = new RetryChannel(outboundPort, outboundPort, config, logger, (sessionId, text) => {
    const record = manager.findBySessionId(sessionId);
    if (record === undefined) return Promise.reject(new Error(`会话不存在: ${sessionId}`));
    return manager.submitPrompt(record, text);
  }, present);

  // ── 会话确认通道（/clear、/new 在会话还在时先问一次） ──
  // 同样不 install：只被命令发起、被 interaction 分发调用
  manager.sessionConfirmChannel = new SessionConfirmChannel(manager, outboundPort, outboundPort, logger);

  // ── 按钮点击回调（interaction）：统一分发到问答/审批通道 ──
  bot.on('interaction', async (_iCtx: unknown, event: InteractionEvent) => {
    // 按钮只认绑定用户：非 owner 的点击不登记凭证、不分发、不回 ack
    if (!chat.isOwner(event.user_openid)) return;
    // 记录互动事件 id，作为后续被动回复候选（event_id，仅内存）
    replyStore.recordEvent('c2c', event.user_openid, event.id);

    const raw = event.data?.resolved?.button_data;
    const matched = raw !== undefined && ask.handleButton(raw, event.user_openid);
    // ack 是入站回执，不是出站消息：当场回，不进发送队列
    void bot.acknowledgeInteraction(event.id, matched ? 0 : 3).catch((err: unknown) => {
      logger.warn(`qqterm: interaction ack failed: ${errorMessage(err)}`);
    });
  });

  bot.on('error', (err: unknown) => {
    logger.error(`bot error: ${errorMessage(err)}`);
  });

  // 掉线可观测：willReconnect=false 表示不会再重连（随后 bot.start() 的 Promise 会失败）。
  bot.on('disconnected', (event: GatewayDisconnect) => {
    const detail = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ''}`;
    if (event.willReconnect) {
      logger.warn(`Bot disconnected (${detail}), reconnecting...`);
    } else {
      logger.error(`Bot disconnected permanently (${detail}), giving up`);
      // 不会自动重连了：积压消息已经没有送达路径，先丢掉再释放全部持有。
      // 会话不 cancel、不 dispose，仍可在 Web 端继续；重新扫码后由用户手动接回。
      sender.drop();
      manager.releaseAll('gateway');
    }
  });

  onGatewayConnected(bot, (event) => {
    gateway.markConnected();
    logger.info(`Bot ${event} appId=${config.appId}`);

    // 通道恢复：补发断线期间积压的消息（按会话、按原顺序），卡片也在同一条队列里
    void sender.flush();

    // 启动恢复：把上次的会话接回来，避免「/status 说未建立、下一条消息又能接回」。
    // 失败时主动推一条带重试入口的消息——重启后没有入站消息，只能发给持久化的
    // 最后交互用户（/sessions resume 是幂等的，重试安全）。
    void manager.restoreCurrentSession()
      .then(async (outcome) => {
        if (outcome.kind !== 'failed') return;
        const reason = outcome.locked ? '另一个客户端正在使用' : '宿主报错';
        const text = [
          `⚠️ 上次的会话没能恢复（${reason}）`,
          commandLink(`/sessions resume #${shortSessionId(outcome.sessionId)}`, '重试恢复'),
        ].join('\n');
        sendText(text);
      })
      .catch((err: unknown) => {
        logger.warn(`启动恢复会话失败: ${errorMessage(err)}`);
      });

    // 上一次 /plugins reload 的结果只能靠状态文件带到这个 fiber：连上后补发一条被动回复。
    // reconcile 可能还在 dispose 旧 fiber（实测约 10s）：结论没落盘时 announce 转后台轮询。
    void reloader.announce().catch((err: unknown) => {
      logger.warn(`热重载结果播报失败: ${errorMessage(err)}`);
    });

    // 插件安装可能把 qqterm 自己换掉：新 fiber 连上后补发上一次安装 / 更新的结果
    void installer.announce().catch((err: unknown) => {
      logger.warn(`插件操作结果播报失败: ${errorMessage(err)}`);
    });

    // 指令面板：连上后把当前命令推到私聊全局面板。
    // 每次连接（含续传）都同步一次，面板被外部删掉也能自愈；总开关关闭或没选命令时
    // 删除归属面板，避免旧内容残留。失败只记 warn（OpenAPI 未开通时这里会拿到 4xx）。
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

    // 自定义菜单：单聊窗口底部的固定入口（四个按钮 + 权限 / 思考两个子菜单）
    if (config.menu.autoSync) {
      void (async () => {
        try {
          const result = await syncCommandMenu(bot.api, commands, logger);
          logger.info(`自定义菜单已同步: ${result.count} 项`);
        } catch (err) {
          logger.warn(`qqterm: 自定义菜单同步失败: ${errorMessage(err)}`);
        }
      })();
    }
  });

  // ── 富媒体过期清理（与下载开关解耦：关掉下载也要清理旧文件） ──
  startMediaCleanup(ctx, config.media.ttlHours, logger);

  // ── 后台检查插件更新（结果只进 `/plugins` 列表，不推送、不自动装） ──
  startUpdateCheck(ctx, installer, logger);

  // ── 生命周期 ──
  (ctx as unknown as { effect(fn: () => (() => Promise<void>) | void, name?: string): void })
    .effect(() => {
      logger.info(`Starting bot (appId=${config.appId})`);
      // 启动与后续重试都放到 HMR 事务外：socket、定时器及其派生异步链一旦继承
      // executing=true，入站消息写配置时会被宿主判成嵌套事务。
      outsideHmrTransaction(ctx, () => gateway.run());

      return async () => {
        logger.info('Shutting down');
        // 先断接收再拆会话：disposeAll 期间还开着 socket 的话，新到的消息会被
        // 半活的 fiber 收下（seq 已落盘，新实例不会补发），等于静默丢掉。
        await gateway.stop();
        await manager.disposeAll();
        gatewaySession.flush();
        replyStore.dispose();
      };
    }, 'qqterm.lifecycle');
}
