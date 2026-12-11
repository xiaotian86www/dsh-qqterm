/**
 * 平台层：唯一直接调用 QQ bot 的地方。
 *
 * 只提供两个动作：发一条 markdown、发一条带键盘的 markdown。不切分、不改写内容、
 * 不重试、不判失败——这些都在上层的发送层（delivery.ts）。被动回复凭证由
 * reply-bot 在装饰 bot 实例时补齐，这里不感知。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { ReplyTarget } from '../types.ts';

/** QQ Bot 发送接口：只发静态 markdown（被动凭证由 reply-bot 补齐） */
export interface QQBotSender {
  sendMarkdown(target: ReplyTarget, content: string, opts?: { keyboard?: InlineKeyboard }): Promise<unknown>;
}

/** 平台层接口：整条消息进来，整条消息出去 */
export interface QQPlatform {
  /** 发一条 markdown（调用方已保证长度，平台层不切） */
  sendMarkdown(target: ReplyTarget, markdown: string): Promise<void>;
  /** 发一条带键盘的 markdown（卡片：不分片） */
  sendKeyboard(target: ReplyTarget, markdown: string, keyboard: InlineKeyboard): Promise<void>;
}

/** 把 bot 包成平台层：两个方法都只做转发，失败原样抛出 */
export function createPlatform(bot: QQBotSender): QQPlatform {
  return {
    async sendMarkdown(target, markdown) {
      await bot.sendMarkdown(target, markdown);
    },
    async sendKeyboard(target, markdown, keyboard) {
      await bot.sendMarkdown(target, markdown, { keyboard });
    },
  };
}
