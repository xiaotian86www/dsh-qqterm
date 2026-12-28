/** /retry — 重发当前会话上一条用户消息；失败卡片上的重发按钮失效（超时 / 键盘不可用）时的兜底 */
import type { CommandDeps, SlashCommand } from './types.ts';
import { queuedPromptReceipt, steeredPromptReceipt } from '../session-source.ts';
import { RECEIPT_TTL_MS } from './receipt.ts';

/** 新会话没有上一条可重发 */
const NO_PROMPT = '⚠️ 没有可重发的消息';

export function retryCommand({ manager, sendText }: CommandDeps): SlashCommand {
  return {
    name: 'retry',
    group: '生成控制',
    description: '重发上一条消息',
    handler: async () => {
      const outcome = await manager.retryLastPrompt();
      if (outcome.ok) {
        if (outcome.placement === 'started') return '✅ 已重发上一条消息';
        const title = await manager.sessionTitle(outcome.sessionId);
        const current = manager.isCurrentSession(outcome.sessionId);
        const text = outcome.placement === 'queued'
          ? queuedPromptReceipt(
            outcome.sessionId,
            title,
            outcome.messageId,
            current,
            manager.canMutateQueue(),
          )
          : steeredPromptReceipt(outcome.sessionId, title, current);
        sendText(text, RECEIPT_TTL_MS);
        return;
      }
      if (outcome.reason === 'no-session' || outcome.reason === 'no-prompt') return NO_PROMPT;
      return `❌ 重发失败: ${outcome.message ?? '未知原因'}`;
    },
  };
}
