/**
 * 内容层：一段要发出去的话，按通道容量成形。
 *
 * 只有两种形状：
 *   renderText    可切分的正文（命令回复、会话正文、提示）
 *   renderPrompt  一张带键盘的卡：一整条，不切分（切开会把按钮与正文拆开）
 *
 * 纯函数：不看结果、不重试、不改写。行内标签规整与切分都在切分前完成。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import { fitInlineTags, splitForLimit } from './chunker.ts';

/** 通道一次能接收的一条消息 */
export interface Frame {
  readonly markdown: string;
  readonly keyboard?: InlineKeyboard;
}

/** 一段可切分的正文：空内容得到空数组 */
export function renderText(text: string, capacity: number): Frame[] {
  if (text === '') return [];
  return splitForLimit(fitInlineTags(text, capacity), capacity).map((markdown) => ({ markdown }));
}

/** 一张卡：一条消息，键盘必填、不可切分 */
export function renderPrompt(text: string, capacity: number, keyboard: InlineKeyboard): Frame[] {
  if (text === '') return [];
  return [{ markdown: fitInlineTags(text, capacity), keyboard }];
}
