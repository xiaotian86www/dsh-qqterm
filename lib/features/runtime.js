import { errorMessage } from "../errors.js";
import { SessionManager } from "./session/index.js";
import { createSessionPresenter } from "./session-source.js";
import { createOutboundRouter, sessionViewOf } from "./outbound.js";
import { DeliverablesDeliverer } from "./deliverables.js";
import { buildCommandList } from "./commands/index.js";
import { createSessionInbound } from "./session/inbound.js";
import { QuestionChannel } from "./question-channel.js";
import { ApprovalChannel } from "./approval-channel.js";
import { RetryChannel } from "./retry-channel.js";
import { SessionConfirmChannel } from "./session-confirm.js";
import { commandLink } from "./shared/inline.js";
import { shortSessionId } from "./shared/utils.js";
export function createFeatureRuntime(deps) {
    const { agents, host, model, config, logger, outbound: outboundPort, shell, reloader, installer, prepareEvent } = deps;
    const manager = new SessionManager(host, model, agents, config, logger);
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
        if (record === undefined)
            return Promise.reject(new Error(`会话不存在: ${sessionId}`));
        return manager.submitPrompt(record, text);
    }, present);
    manager.sessionConfirmChannel = new SessionConfirmChannel(manager, outboundPort, outboundPort, logger);
    return {
        commands,
        inbound,
        install(ctx) {
            questionChannel.install(ctx);
            approvalChannel.install(ctx);
        },
        restoreCurrentSession() {
            void manager.restoreCurrentSession()
                .then(async (outcome) => {
                if (outcome.kind !== 'failed')
                    return;
                const reason = outcome.locked ? '另一个客户端正在使用' : '宿主报错';
                const text = [
                    `⚠️ 上次的会话没能恢复（${reason}）`,
                    commandLink(`/sessions resume #${shortSessionId(outcome.sessionId)}`, '重试恢复'),
                ].join('\n');
                sendText(text);
            })
                .catch((err) => {
                logger.warn(`启动恢复会话失败: ${errorMessage(err)}`);
            });
        },
        releaseAll(reason) {
            manager.releaseAll(reason);
        },
        disposeAll: () => manager.disposeAll(),
    };
}
//# sourceMappingURL=runtime.js.map