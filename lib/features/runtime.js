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
import { commandLink } from "./format/inline.js";
import { shortSessionId } from "./session/session-id.js";
export function createFeatureRuntime(deps) {
    const { agents, host, model, config, logger, outbound: outboundPort, shell, reloader, installer, prefs, fallbackWorkspacePath } = deps;
    let manager;
    let present;
    const channelPresent = (sessionId, markdown, withFooter) => present(sessionId, markdown, withFooter);
    const questionChannel = new QuestionChannel(outboundPort, outboundPort, config, logger, channelPresent);
    const approvalChannel = new ApprovalChannel(outboundPort, logger, channelPresent);
    const retryChannel = new RetryChannel(outboundPort, outboundPort, config, logger, (sessionId, text) => manager.retryLastPrompt(sessionId, text), channelPresent);
    const sessionConfirmChannel = new SessionConfirmChannel(outboundPort, outboundPort, logger);
    const interactions = {
        hasPendingQuestion: (sessionId) => questionChannel.hasPending(sessionId),
        answerQuestion: (sessionId, text) => questionChannel.answer(sessionId, text),
        replayApproval: (sessionId) => {
            if (!approvalChannel.hasPending(sessionId))
                return false;
            approvalChannel.replayPending(sessionId);
            return true;
        },
        replayQuestion: (sessionId) => {
            if (!questionChannel.hasPending(sessionId))
                return false;
            questionChannel.replayPending(sessionId);
            return true;
        },
        offerRetry: (sessionId, lastPrompt, failure, retries) => retryChannel.offer(sessionId, lastPrompt, failure, retries),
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
            if (sessionId === undefined || manager.findBySessionId(sessionId) === undefined)
                return next();
            return questionChannel.handleRequest(request, next);
        },
        approval: (request, next) => {
            const sessionId = request.sessionId;
            if (sessionId === undefined || manager.findBySessionId(sessionId) === undefined)
                return next();
            return approvalChannel.handleRequest(request, next);
        },
    });
    return {
        commands,
        inbound,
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