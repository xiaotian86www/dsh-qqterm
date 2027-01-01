import type { SessionManager } from './index.ts';
import { WorktreeError, worktreeErrorText, worktreeReceipt } from './index.ts';
import { errorMessage } from '../../errors.ts';
import type { Logger } from '../../types.ts';
import type { InboundMessage, InboundPort, OutboundPort } from '../ports.ts';
import { handleInbound, inboundBody } from '../inbound.ts';
import type { SessionRecord } from './types.ts';
import { createCommandRouter } from '../commands/dispatch.ts';
import type { CommandRegistry } from '../commands/availability.ts';
import { commandLink } from '../format/inline.ts';

export interface SessionInboundDeps {
  manager: SessionManager;
  logger: Logger;
  sendText: OutboundPort['text'];
  commands: CommandRegistry;
  maxQueue: number;
}

export function createSessionInbound(deps: SessionInboundDeps): InboundPort {
  const { manager, logger, sendText, commands, maxQueue } = deps;
  const router = createCommandRouter(commands, { manager, logger, sendText });
  let busy = false;
  const buffered: InboundMessage[] = [];

  async function process(frame: InboundMessage): Promise<void> {
    const body = inboundBody(frame);
    if (body === null) return;
      if (manager.isSessionFeatureEnabled?.() === false) {
      sendText(`⚠️ 会话功能已关闭，消息未接收\n${commandLink('/session on', '开启会话功能')}`);
      return;
    }
    const record = await createSession(manager, logger, sendText);
    if (record === undefined) return;
    await handleInbound(body, record, manager, logger, sendText);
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
): Promise<SessionRecord | undefined> {
  let opened: Awaited<ReturnType<SessionManager['getOrCreateResult']>>;
  try {
    opened = await manager.getOrCreateResult();
  } catch (err) {
    logger.error(`ERROR creating session: ${errorMessage(err)}`);
    try {
      const text = err instanceof WorktreeError
        ? worktreeErrorText(err)
        : '⚠️ 处理消息时出现异常';
      sendText(text);
    } catch (sendErr) {
      logger.error(`fallback reply failed: ${errorMessage(sendErr)}`);
    }
    return undefined;
  }

  if (opened.worktreeReceipt !== undefined) {
    try {
      sendText(worktreeReceipt(opened.worktreeReceipt));
    } catch (sendErr) {
      logger.warn(`worktree notice failed: ${errorMessage(sendErr)}`);
    }
  }

  if (opened.teamError !== undefined) {
    try {
      sendText(`⚠️ 团队模式没开: ${opened.teamError}`);
    } catch (sendErr) {
      logger.warn(`team notice failed: ${errorMessage(sendErr)}`);
    }
  }

  if (opened.settingWarning !== undefined) {
    try {
      sendText(`⚠️ 设置没生效: ${opened.settingWarning}`);
    } catch (sendErr) {
      logger.warn(`setting notice failed: ${errorMessage(sendErr)}`);
    }
  }

  return opened.record;
}
