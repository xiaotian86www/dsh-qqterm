/**
 * 会话层入站 — 回答与普通消息进入功能层之前的最后一段。
 *
 * 会话归属与建会话都在这里：普通消息先落到一个会话，再把 sessionId 交给功能层；
 * 回答文本只按显式 target 或当前会话来配对，不猜着送给别的会话。按钮点击按请求
 * id 直接配对，不经过会话层。
 * 创建失败与建树/团队/设置的补告警也在这里发，功能层只处理已经建好的会话。
 */
import type { SessionManager } from './index.ts';
import { WorktreeError, worktreeErrorText, worktreeReceipt } from './index.ts';
import { errorMessage } from '../shared/utils.ts';
import type { Logger } from '../../types.ts';
import type { InboundMessage, InboundPort, OutboundPort } from '../ports.ts';
import { handleInbound, hasInboundContent } from '../inbound.ts';
import { createCommandRouter } from '../commands/dispatch.ts';
import type { SlashCommand } from '../commands/types.ts';

export interface SessionInboundDeps {
  manager: SessionManager;
  logger: Logger;
  /** 发提示文本（已接出站的无归属路径：分片 + 排队 + 重试） */
  sendText: OutboundPort['text'];
  /** 功能层命令目录：入站命令解析的唯一来源 */
  commands: readonly SlashCommand[];
  /** 普通提示词的合并缓冲上限 */
  maxQueue: number;
}

export function createSessionInbound(deps: SessionInboundDeps): InboundPort {
  const { manager, logger, sendText, commands, maxQueue } = deps;
  const router = createCommandRouter(commands, { manager, logger, sendText });
  let busy = false;
  const buffered: InboundMessage[] = [];

  async function process(frame: InboundMessage): Promise<void> {
    if (!hasInboundContent(frame)) return;
    const record = await createSession(manager, logger, sendText);
    if (record === undefined) return;
    await handleInbound({
      text: frame.text,
      attachments: frame.attachments,
      ...(frame.quote === undefined ? {} : { quote: frame.quote }),
      sessionId: record.sessionId,
    }, manager, logger, sendText);
  }

  return {
    async message(frame) {
      if (await router.handle(frame)) return;
      if (busy) {
        if (buffered.length >= maxQueue) {
          logger.debug?.('qqterm: 入站合并缓冲已满，丢弃消息');
          return;
        }
        buffered.push(frame);
        return;
      }

      busy = true;
      let failure: unknown;
      let current: InboundMessage | undefined = frame;
      try {
        while (current !== undefined) {
          try {
            await process(current);
          } catch (err) {
            if (current === frame && failure === undefined) failure = err;
            else logger.error(`ERROR processing message: ${errorMessage(err)}`);
          }
          current = buffered.length === 0 ? undefined : mergeInbound(buffered.splice(0));
        }
      } finally {
        busy = false;
      }
      if (failure !== undefined) throw failure;
    },
  };
}

function mergeInbound(messages: readonly InboundMessage[]): InboundMessage {
  if (messages.length === 1) return messages[0]!;
  const quote = messages.find((message) => message.quote !== undefined)?.quote;
  return {
    text: messages.filter((message) => message.text !== '').map((message) => message.text).join('\n'),
    attachments: messages.flatMap((message) => message.attachments),
    ...(quote === undefined ? {} : { quote }),
  };
}

async function createSession(
  manager: SessionManager,
  logger: Logger,
  sendText: OutboundPort['text'],
): Promise<{ sessionId: string } | undefined> {
  let record;
  try {
    record = await manager.getOrCreate();
  } catch (err) {
    logger.error(`ERROR creating session: ${errorMessage(err)}`);
    // 兜底回复：会话创建失败时告知用户，避免静默无响应
    try {
      // 工作树失败是最常见的一种：说清「会话没建」或「目录回不来」，别混进通用兜底
      const text = err instanceof WorktreeError
        ? worktreeErrorText(err)
        : '⚠️ 处理消息时出现异常';
      sendText(text);
    } catch (sendErr) {
      logger.error(`fallback reply failed: ${errorMessage(sendErr)}`);
    }
    return undefined;
  }

  // `/new --worktree` 的建树回执只发一次：说清会话落在哪、树从哪拉出
  if (record.worktreeReceipt !== undefined) {
    const receipt = record.worktreeReceipt;
    delete record.worktreeReceipt;
    try {
      sendText(worktreeReceipt(receipt));
    } catch (sendErr) {
      logger.warn(`worktree notice failed: ${errorMessage(sendErr)}`);
    }
  }

  // `/new --team` 的团队模式要到建会话时才真正开启：没开成时在这里补一句——
  // 回执不再提团队模式，失败不能悄无声息地落空
  if (record.teamError !== undefined) {
    const teamError = record.teamError;
    delete record.teamError;
    try {
      sendText(`⚠️ 团队模式没开: ${teamError}`);
    } catch (sendErr) {
      logger.warn(`team notice failed: ${errorMessage(sendErr)}`);
    }
  }

  // 新会话的待定模型/强度/权限在创建后应用：某项失败时在这里补一句——
  // 会话本身已经建好，不能因为一项设置失败就吞掉整条消息
  if (record.settingWarning !== undefined) {
    const settingWarning = record.settingWarning;
    delete record.settingWarning;
    try {
      sendText(`⚠️ 设置没生效: ${settingWarning}`);
    } catch (sendErr) {
      logger.warn(`setting notice failed: ${errorMessage(sendErr)}`);
    }
  }

  return { sessionId: record.sessionId };
}