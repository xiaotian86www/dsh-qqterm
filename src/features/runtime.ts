/** 功能层组装入口：把会话语义、通道、命令、出站路由与入站统一接在一次创建里。 */
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import type { HostPort } from './host-port.ts';
import type { ModelPort } from './model-port.ts';
import type { ShellPort } from './shell-port.ts';
import type { InboundPort, OutboundPort } from './ports.ts';
import type { Reloader, PluginInstaller } from './commands/plugin-admin.ts';
import type { DshAgentRegistry } from './session/index.ts';
import { SessionManager } from './session/index.ts';
import type { SessionInteractions } from './session/session-manager.ts';
import { createSessionPresenter, type SessionPresenter } from './session-source.ts';
import { createOutboundRouter, sessionViewOf } from './outbound.ts';
import { DeliverablesDeliverer } from './deliverables.ts';
import { buildCommandList } from './commands/index.ts';
import type { SlashCommand } from './commands/types.ts';
import { createSessionInbound } from './session/inbound.ts';
import { QuestionChannel } from './question-channel.ts';
import { ApprovalChannel } from './approval-channel.ts';
import { RetryChannel } from './retry-channel.ts';
import { SessionConfirmChannel } from './session-confirm.ts';
import { commandLink } from './format/inline.ts';
import { shortSessionId } from './session/session-id.ts';
import type { SessionPrefs } from './session/prefs.ts';

export interface FeatureRuntimeDeps {
  agents: DshAgentRegistry;
  host: HostPort;
  model: ModelPort;
  config: QQTermConfig;
  logger: Logger;
  outbound: OutboundPort;
  shell: ShellPort;
  reloader: Reloader;
  installer: PluginInstaller;
  prefs: SessionPrefs;
  fallbackWorkspacePath: string;
}

export interface FeatureRuntime {
  readonly commands: readonly SlashCommand[];
  readonly inbound: InboundPort;
  /** 启动恢复：失败时主动发一条带重试入口的消息。 */
  restoreCurrentSession(): void;
  releaseAll(reason: string): void;
  disposeAll(): Promise<void>;
}

export function createFeatureRuntime(deps: FeatureRuntimeDeps): FeatureRuntime {
  const { agents, host, model, config, logger, outbound: outboundPort, shell, reloader, installer, prefs, fallbackWorkspacePath } = deps;
  let manager!: SessionManager;
  let present!: SessionPresenter;
  const channelPresent: SessionPresenter = (sessionId, markdown, withFooter) =>
    present(sessionId, markdown, withFooter);
  const questionChannel = new QuestionChannel(outboundPort, outboundPort, config, logger, channelPresent);
  const approvalChannel = new ApprovalChannel(outboundPort, logger, channelPresent);
  const retryChannel = new RetryChannel(
    outboundPort,
    outboundPort,
    config,
    logger,
    (sessionId, text) => manager.retryLastPrompt(sessionId, text),
    channelPresent,
  );
  const sessionConfirmChannel = new SessionConfirmChannel(outboundPort, outboundPort, logger);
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
  manager = new SessionManager(host, model, agents, config, logger, prefs, fallbackWorkspacePath, interactions);
  present = createSessionPresenter(sessionViewOf(manager));
  const deliverables = new DeliverablesDeliverer(outboundPort, config, logger, present);
  const replay = createOutboundRouter(manager, outboundPort, config, logger, deliverables, present);
  replay.install(host);
  const sendText = outboundPort.text;
  const commands = buildCommandList({
    manager,
    logger,
    reloader,
    installer,
    replay,
    sendText,
    sendFile: (path) => outboundPort.file(path),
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

  return {
    commands,
    inbound,
    restoreCurrentSession() {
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
    },
    releaseAll(reason: string) {
      manager.releaseAll(reason);
    },
    disposeAll: () => manager.disposeAll(),
  };
}
