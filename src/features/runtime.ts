/** 功能层组装入口：先构造外壳，再注入依赖并装配内部对象，最后把会话回调交给宿主。 */
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import type { HostPort } from './host-port.ts';
import type { ShellPort } from './shell-port.ts';
import type { InboundPort, OutboundPort } from './ports.ts';
import type { Reloader, PluginInstaller } from './commands/plugin-admin.ts';
import type { DshAgentRegistry } from './session/index.ts';
import { SessionManager } from './session/index.ts';
import type { SessionInteractions } from './session/session-manager.ts';
import { createSessionPresenter, type SessionPresenter } from './session-source.ts';
import { createOutboundRouter, sessionViewOf } from './outbound.ts';
import { DeliverablesDeliverer } from './deliverables.ts';
import { buildCommandRegistry } from './commands/index.ts';
import type { CommandRegistry } from './commands/availability.ts';
import type { SlashCommand } from './commands/types.ts';
import { createSessionInbound } from './session/inbound.ts';
import { QuestionChannel } from './question-channel.ts';
import { ApprovalChannel } from './approval-channel.ts';
import { RetryChannel } from './retry-channel.ts';
import { SessionConfirmChannel } from './session-confirm.ts';
import { commandLink } from './format/inline.ts';
import { shortSessionId } from './session/session-id.ts';
import type { SessionPrefs } from './session/prefs.ts';
import { createSessionLinkRewriter } from './file-links.ts';

/** 跨层依赖；配置与日志在构造时传入，不在这里重复。 */
export interface FeatureRuntimeDeps {
  agents: DshAgentRegistry;
  host: HostPort;
  outbound: OutboundPort;
  shell: ShellPort;
  reloader: Reloader;
  installer: PluginInstaller;
  prefs: SessionPrefs;
  fallbackWorkspacePath: string;
}

export interface FeatureRuntime {
  /** 当前可用命令；每次调用现查能力，不缓存 */
  visibleCommands(): readonly SlashCommand[];
  readonly inbound: InboundPort;
  /** 注入跨层依赖并建好内部对象；只允许调用一次。 */
  wire(deps: FeatureRuntimeDeps): void;
  /** 把会话回调交给宿主；wired 后才能调用。 */
  install(): void;
  /** 启动恢复：失败时主动发一条带重试入口的消息。 */
  restoreCurrentSession(): void;
  releaseAll(reason: string): void;
  disposeAll(): Promise<void>;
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
  const requireReady = (): Assembled => {
    if (ready === undefined) throw new Error('功能层尚未 wire');
    return ready;
  };

  return {
    visibleCommands() { return requireReady().commands.visible(); },
    get inbound() { return requireReady().inbound; },

    wire(deps) {
      if (ready !== undefined) throw new Error('功能层已 wire');
      ready = assemble(deps, config, logger);
    },

    install() {
      requireReady().install();
    },

    restoreCurrentSession() {
      const manager = requireReady().manager;
      void manager.restoreCurrentSession()
        .then(async (outcome) => {
          if (outcome.kind !== 'failed') return;
          const reason = outcome.locked ? '另一个客户端正在使用' : '宿主报错';
          const text = [
            `⚠️ 上次的会话没能恢复（${reason}）`,
            commandLink(`/sessions resume #${shortSessionId(outcome.sessionId)}`, '重试恢复'),
          ].join('\n');
          requireReady().outbound.text(text);
        })
        .catch((err: unknown) => {
          logger.warn(`启动恢复会话失败: ${errorMessage(err)}`);
        });
    },

    releaseAll(reason: string) {
      requireReady().manager.releaseAll(reason);
    },

    disposeAll: () => requireReady().manager.disposeAll(),
  };
}

/** 内部对象都在这里建；构造期不做任何宿主订阅或发送。 */
function assemble(
  deps: FeatureRuntimeDeps,
  config: QQTermConfig,
  logger: Logger,
): Assembled {
  const { agents, host, outbound, shell, reloader, installer, prefs, fallbackWorkspacePath } = deps;
  let manager!: SessionManager;
  let present!: SessionPresenter;
  const channelPresent: SessionPresenter = (sessionId, markdown, withFooter) =>
    present(sessionId, markdown, withFooter);
  const questionChannel = new QuestionChannel(outbound, config, logger, channelPresent);
  const approvalChannel = new ApprovalChannel(outbound, logger, channelPresent);
  const retryChannel = new RetryChannel(
    outbound,
    config,
    logger,
    (sessionId, text) => manager.retryLastPrompt(sessionId, text),
    channelPresent,
  );
  const sessionConfirmChannel = new SessionConfirmChannel(outbound, logger);
  const interactions: SessionInteractions = {
    hasPendingQuestion: (sessionId) => questionChannel.hasPending(sessionId),
    answerQuestion: (sessionId, text) => questionChannel.answer(sessionId, text),
    replayApproval: (sessionId) => {
      if (!approvalChannel.hasPending(sessionId)) return false;
      approvalChannel.replayPending(sessionId);
      return true;
    },
    replayQuestion: (sessionId) => {
      if (!questionChannel.hasPending(sessionId)) return false;
      questionChannel.replayPending(sessionId);
      return true;
    },
    offerRetry: (sessionId, lastPrompt, failure, retries) =>
      retryChannel.offer(sessionId, lastPrompt, failure, retries),
    offerConfirmation: (action, run) => {
      sessionConfirmChannel.offer({ action, run });
    },
    cancelPending: (sessionId) => {
      questionChannel.cancelPending(sessionId);
      approvalChannel.cancelPending(sessionId);
      retryChannel.cancelPending(sessionId);
      sessionConfirmChannel.cancelPending();
    },
    handoffPending: (sessionId) => {
      questionChannel.handoffPending(sessionId);
      void approvalChannel.handoffPending(sessionId);
      retryChannel.cancelPending(sessionId);
    },
    cancelConfirmation: () => {
      sessionConfirmChannel.cancelPending();
    },
  };
  manager = new SessionManager(host, agents, config, logger, prefs, fallbackWorkspacePath, interactions);
  const basePresent = createSessionPresenter(sessionViewOf(manager));
  // 会话内的正文都会经过这里：宿主提问、审批、重试与交付物不一定走 outbound 路由，
  // 但在会话目录已知时，本地文件链接同样要改写成可点击的 /get。
  const rewriteSessionLinks = createSessionLinkRewriter(manager);
  present = (sessionId, markdown, withFooter) =>
    basePresent(sessionId, rewriteSessionLinks(sessionId, markdown), withFooter);
  const sendText: OutboundPort['text'] = (text, ttlMs) => {
    outbound.text(rewriteSessionLinks(manager.currentSessionId(), text), ttlMs);
  };
  const deliverables = new DeliverablesDeliverer(outbound, config, logger, present);
  const replay = createOutboundRouter(manager, outbound, config, logger, deliverables, present);
  const commands = buildCommandRegistry({
    manager,
    logger,
    reloader,
    installer,
    replay,
    sendText,
    sendFile: (path) => outbound.file(path),
    shell,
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
          if (sessionId === undefined || manager.findBySessionId(sessionId) === undefined) return next();
          return questionChannel.handleRequest(request, next);
        },
        approval: (request, next) => {
          const sessionId = request.sessionId;
          if (sessionId === undefined || manager.findBySessionId(sessionId) === undefined) return next();
          return approvalChannel.handleRequest(request, next);
        },
      });
    },
  };
}
