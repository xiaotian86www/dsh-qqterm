/** 功能层组装入口：把会话语义、通道、命令、出站路由与入站统一接在一次创建里。 */
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import type { AgentPort, HostPort } from './host-port.ts';
import type { ModelPort } from './model-port.ts';
import type { ShellPort } from './shell-port.ts';
import type { InboundPort, OutboundPort } from './ports.ts';
import type { SessionEventPreparer } from './events.ts';
import type { Reloader, PluginInstaller } from './commands/plugin-admin.ts';
import { SessionManager } from './session/index.ts';
import { createSessionPresenter } from './session-source.ts';
import { createOutboundRouter, sessionViewOf } from './outbound.ts';
import { DeliverablesDeliverer } from './deliverables.ts';
import { buildCommandList } from './commands/index.ts';
import type { SlashCommand } from './commands/types.ts';
import { createSessionInbound } from './session/inbound.ts';
import { QuestionChannel } from './question-channel.ts';
import { ApprovalChannel } from './approval-channel.ts';
import { RetryChannel } from './retry-channel.ts';
import { SessionConfirmChannel } from './session-confirm.ts';
import { commandLink } from './shared/inline.ts';
import { shortSessionId } from './shared/utils.ts';

export interface FeatureRuntimeDeps {
  host: HostPort & AgentPort;
  model: ModelPort;
  config: QQTermConfig;
  logger: Logger;
  outbound: OutboundPort;
  shell: ShellPort;
  reloader: Reloader;
  installer: PluginInstaller;
  prepareEvent?: SessionEventPreparer;
}

export interface FeatureRuntime {
  readonly commands: readonly SlashCommand[];
  readonly inbound: InboundPort;
  /** 把问答 / 审批通道挂到宿主端口上，由适配层把宿主 waterfall 换算后转进来。 */
  install(): void;
  /** 启动恢复：失败时主动发一条带重试入口的消息。 */
  restoreCurrentSession(): void;
  releaseAll(reason: string): void;
  disposeAll(): Promise<void>;
}

export function createFeatureRuntime(deps: FeatureRuntimeDeps): FeatureRuntime {
  const { host, model, config, logger, outbound: outboundPort, shell, reloader, installer, prepareEvent } = deps;
  const manager = new SessionManager(host, model, config, logger);
  const present = createSessionPresenter(sessionViewOf(manager));
  const deliverables = new DeliverablesDeliverer(outboundPort, config, logger, present);
  const replay = createOutboundRouter(manager, outboundPort, config, logger, deliverables, present);
  replay.install(host, prepareEvent);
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
  const questionChannel = new QuestionChannel(manager, outboundPort, outboundPort, config, logger, present);
  manager.questionChannel = questionChannel;
  const approvalChannel = new ApprovalChannel(manager, outboundPort, logger, present);
  manager.approvalChannel = approvalChannel;
  manager.retryChannel = new RetryChannel(outboundPort, outboundPort, config, logger, (sessionId, text) => {
    const record = manager.findBySessionId(sessionId);
    if (record === undefined) return Promise.reject(new Error(`会话不存在: ${sessionId}`));
    return manager.submitPrompt(record, text);
  }, present);
  manager.sessionConfirmChannel = new SessionConfirmChannel(manager, outboundPort, outboundPort, logger);

  return {
    commands,
    inbound,
    install() {
      questionChannel.install(host);
      approvalChannel.install(host);
    },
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
