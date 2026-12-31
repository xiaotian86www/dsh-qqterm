import { errorMessage } from "../errors.js";
import { SessionManager } from "./session/index.js";
import { createSessionPresenter } from "./session-source.js";
import { createOutboundRouter, sessionViewOf } from "./outbound.js";
import { buildCommandRegistry } from "./commands/index.js";
import { createSessionInbound } from "./session/inbound.js";
import { QuestionChannel } from "./question-channel.js";
import { ApprovalChannel } from "./approval-channel.js";
import { RetryChannel } from "./retry-channel.js";
import { SessionConfirmChannel } from "./session-confirm.js";
import { commandLink } from "./format/inline.js";
import { displaySessionId } from "./session/session-id.js";
import { createSessionLinkRewriter } from "./file-links.js";
import { renderLifecycleNotice } from "./lifecycle-notice.js";
export function createFeatureRuntime(config, logger) {
    let ready;
    let started = false;
    let stopped = false;
    let restoring;
    const requireReady = () => {
        if (ready === undefined)
            throw new Error('功能层尚未 wire');
        return ready;
    };
    return {
        wire(deps) {
            if (ready !== undefined)
                throw new Error('功能层已 wire');
            ready = assemble(deps, config, logger);
            ready.install();
            return {
                inbound: ready.inbound,
                visibleCommands: () => requireReady().commands.visible(),
            };
        },
        start() {
            const assembled = requireReady();
            if (started)
                throw new Error('功能层已启动');
            if (stopped)
                throw new Error('功能层已停止');
            started = true;
            const manager = assembled.manager;
            assembled.outbound.text(renderLifecycleNotice('started'));
            restoring = manager.restoreCurrentSession()
                .then(async (outcome) => {
                if (outcome.kind !== 'failed' || stopped)
                    return;
                const reason = outcome.locked ? '另一个客户端正在使用' : '宿主报错';
                const text = [
                    `⚠️ 上次的会话没能恢复（${reason}）`,
                    commandLink(`/sessions resume ${displaySessionId(outcome.sessionId)}`, '重试恢复'),
                ].join('\n');
                requireReady().outbound.text(text);
            })
                .catch((err) => {
                logger.warn(`启动恢复会话失败: ${errorMessage(err)}`);
            });
        },
        async stop() {
            const assembled = requireReady();
            if (stopped)
                return;
            stopped = true;
            if (!started)
                return;
            assembled.outbound.text(renderLifecycleNotice('stopped'));
            await restoring;
            await assembled.manager.disposeAll();
        },
    };
}
/** 内部对象集中在这里构造；构造期不订阅宿主也不发送任何消息。 */
function assemble(deps, config, logger) {
    const { agents, host, outbound, shell, installer, prefs, fallbackWorkspacePath } = deps;
    let manager;
    let present;
    const channelPresent = (sessionId, markdown, withFooter) => present(sessionId, markdown, withFooter);
    const questionChannel = new QuestionChannel(outbound, config, logger, channelPresent);
    const approvalChannel = new ApprovalChannel(outbound, logger, channelPresent);
    const retryChannel = new RetryChannel(outbound, config, logger, (sessionId, text) => manager.retryLastPrompt(sessionId, text), channelPresent);
    const sessionConfirmChannel = new SessionConfirmChannel(outbound, logger);
    const interactions = {
        hasPendingQuestion: (sessionId) => questionChannel.hasPending(sessionId),
        answerQuestion: (sessionId, text) => questionChannel.answer(sessionId, text),
        replayApproval: (sessionId) => {
            return approvalChannel.replayPending(sessionId);
        },
        replayQuestion: (sessionId) => {
            return questionChannel.replayPending(sessionId);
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
    manager = new SessionManager(host, agents, config, logger, prefs, fallbackWorkspacePath, interactions);
    const basePresent = createSessionPresenter(sessionViewOf(manager));
    // 提问、审批、重试等正文不一定走 outbound 路由，但本地文件链接也要按会话改写；
    // 只要会话已获取，即使暂时解析不出目录，绝对路径链接仍会改写。
    const rewriteSessionLinks = createSessionLinkRewriter(manager);
    present = (sessionId, markdown, withFooter) => basePresent(sessionId, rewriteSessionLinks(sessionId, markdown), withFooter);
    const sendText = (text, ttlMs) => {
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
            if (installed)
                throw new Error('功能层已 install');
            installed = true;
            replay.install(host);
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
        },
    };
}
//# sourceMappingURL=runtime.js.map