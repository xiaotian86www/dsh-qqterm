import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import type { HostPort } from './host-port.ts';
import type { ShellPort } from './shell-port.ts';
import type { InboundPort, OutboundPort } from './ports.ts';
import type { PluginInstaller } from './commands/plugin-admin.ts';
import type { DshAgentRegistry } from './session/index.ts';
import { SessionManager } from './session/index.ts';
import type { SessionInteractions } from './session/session-manager.ts';
import { createSessionPresenter, type SessionPresenter } from './session-source.ts';
import { createOutboundRouter, sessionViewOf } from './outbound.ts';
import { buildCommandRegistry } from './commands/index.ts';
import type { CommandRegistry } from './commands/availability.ts';
import type { SlashCommand } from './commands/types.ts';
import { createSessionInbound } from './session/inbound.ts';
import { QuestionChannel } from './question-channel.ts';
import { ApprovalChannel } from './approval-channel.ts';
import type { SessionPrefs } from './session/prefs.ts';
import { createSessionLinkRewriter } from './file-links.ts';
import { renderLifecycleNotice } from './lifecycle-notice.ts';

export interface FeatureRuntimeDeps {
  agents: DshAgentRegistry;
  host: HostPort;
  outbound: OutboundPort;
  shell: ShellPort;
  installer: PluginInstaller;
  prefs: SessionPrefs;
  fallbackWorkspacePath: string;
  /** 命令表或开关状态变化后通知平台重新同步面板与菜单 */
  refreshCommands?: () => void | Promise<void>;
}

export interface FeatureRuntime {
  /** 只允许调用一次；注入依赖并在内部安装处理器，返回供装配接线的端口。 */
  wire(deps: FeatureRuntimeDeps): FeaturePorts;
  /** 激活功能：恢复当前会话并提交启动通知；只允许调用一次。 */
  start(): void;
  /** 停用功能：提交退出通知并收尾会话；可重复调用。 */
  stop(): Promise<void>;
  isSessionFeatureEnabled(): boolean;
  setSessionFeatureEnabled(enabled: boolean): void;
}

/** 功能层供装配注入其他层的端口；装配根不直接调用其中的运行时动作。 */
export interface FeaturePorts {
  readonly inbound: InboundPort;
  /** 当前可用命令；每次调用现查能力，不缓存 */
  visibleCommands(): readonly SlashCommand[];
  isSessionFeatureEnabled(): boolean;
  setSessionFeatureEnabled(enabled: boolean): void;
}

interface Assembled {
  readonly commands: CommandRegistry;
  readonly inbound: InboundPort;
  readonly manager: SessionManager;
  readonly outbound: OutboundPort;
  install(): void;
}

export function createFeatureRuntime(config: QQTermConfig, logger: Logger): FeatureRuntime {
  let ready: Assembled | undefined;
  let started = false;
  let stopped = false;
  let restoring: Promise<void> | undefined;
  const requireReady = (): Assembled => {
    if (ready === undefined) throw new Error('功能层尚未 wire');
    return ready;
  };

  return {
    wire(deps) {
      if (ready !== undefined) throw new Error('功能层已 wire');
      ready = assemble(deps, config, logger);
      ready.install();
      return {
        inbound: ready.inbound,
        visibleCommands: () => requireReady().commands.visible(),
        isSessionFeatureEnabled: () => requireReady().manager.isSessionFeatureEnabled(),
        setSessionFeatureEnabled: (enabled) => { requireReady().manager.setSessionFeatureEnabled(enabled); },
      };
    },

    start() {
      const assembled = requireReady();
      if (started) throw new Error('功能层已启动');
      if (stopped) throw new Error('功能层已停止');
      started = true;
      assembled.outbound.text(renderLifecycleNotice('started'));
    },

    async stop() {
      const assembled = requireReady();
      if (stopped) return;
      stopped = true;
      if (!started) return;
      assembled.outbound.text(renderLifecycleNotice('stopped'));
      await restoring;
      await assembled.manager.disposeAll();
    },

    isSessionFeatureEnabled() {
      return requireReady().manager.isSessionFeatureEnabled();
    },

    setSessionFeatureEnabled(enabled) {
      requireReady().manager.setSessionFeatureEnabled(enabled);
    },
  };
}

/** 内部对象集中在这里构造；构造期不订阅宿主也不发送任何消息。 */
function assemble(
  deps: FeatureRuntimeDeps,
  config: QQTermConfig,
  logger: Logger,
): Assembled {
  const { agents, host, outbound, shell, installer, prefs, fallbackWorkspacePath } = deps;
  let manager!: SessionManager;
  let present!: SessionPresenter;
  const channelPresent: SessionPresenter = (sessionId, markdown, withFooter) =>
    present(sessionId, markdown, withFooter);
  const questionChannel = new QuestionChannel(outbound, config, logger, channelPresent);
  const approvalChannel = new ApprovalChannel(outbound, logger, channelPresent);
  const interactions: SessionInteractions = {
    hasPendingQuestion: (sessionId) => questionChannel.hasPending(sessionId),
    pendingUserAction: (sessionId) => {
      if (approvalChannel.hasPending(sessionId)) return 'approval';
      if (questionChannel.hasPending(sessionId)) return 'question';
      return undefined;
    },
    answerQuestion: (sessionId, text) => questionChannel.answer(sessionId, text),
    replayApproval: (sessionId) => {
      return approvalChannel.replayPending(sessionId);
    },
    replayQuestion: (sessionId) => {
      return questionChannel.replayPending(sessionId);
    },
    cancelPending: (sessionId) => {
      questionChannel.cancelPending(sessionId);
      approvalChannel.cancelPending(sessionId);
    },
    handoffPending: (sessionId) => {
      questionChannel.handoffPending(sessionId);
      void approvalChannel.handoffPending(sessionId);
    },
    handoffAllPending: () => {
      questionChannel.handoffAllPending();
      approvalChannel.handoffAllPending();
    },
  };
  manager = new SessionManager(host, agents, config, logger, prefs, fallbackWorkspacePath, interactions);
  const basePresent = createSessionPresenter(sessionViewOf(manager));
  // 提问、审批等正文不一定走 outbound 路由，但本地文件链接也要按会话改写；
  // 只要会话已获取，即使暂时解析不出目录，绝对路径链接仍会改写。
  const rewriteSessionLinks = createSessionLinkRewriter(manager);
  present = (sessionId, markdown, withFooter) =>
    basePresent(sessionId, rewriteSessionLinks(sessionId, markdown), withFooter);
  const sendText: OutboundPort['text'] = (text, ttlMs) => {
    outbound.text(rewriteSessionLinks(manager.currentSessionId(), text), ttlMs);
  };
  const replay = createOutboundRouter(manager, outbound, config, logger, present);
  const commands = buildCommandRegistry({
    manager,
    logger,
    installer,
    replay,
    sendText,
    sendFile: (path) => outbound.file(path),
    shell,
    refreshCommands: deps.refreshCommands,
    schedule: () => host.schedule(),
    gitSummaryMaxFiles: config.gitSummary.maxFiles,
  });
  const inbound = createSessionInbound({
    manager,
    logger,
    sendText,
    commands,
    maxQueue: config.maxQueue,
  });
  let installed = false;
  return {
    commands,
    inbound,
    manager,
    outbound,
    install() {
      if (installed) throw new Error('功能层已 install');
      installed = true;
      replay.install(host);
      host.onRequests({
        question: (request, next) => {
          const sessionId = request.sessionId;
          if (sessionId === undefined || !manager.acceptsSession(sessionId)) return next();
          return questionChannel.handleRequest(request, next);
        },
        approval: (request, next) => {
          const sessionId = request.sessionId;
          if (sessionId === undefined || !manager.acceptsSession(sessionId)) return next();
          return approvalChannel.handleRequest(request, next);
        },
      });
    },
  };
}
