// 内容层：按通道容量成形，纯函数不改写不重试；卡片不切分（切开会把按钮与正文拆开）。
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import { fitInlineTags, splitForLimit } from './chunker.ts';

export interface Frame {
  readonly markdown: string;
  readonly keyboard?: InlineKeyboard;
}

export function renderText(text: string, capacity: number): Frame[] {
  if (text === '') return [];
  return splitForLimit(fitInlineTags(text, capacity), capacity).map((markdown) => ({ markdown }));
}

export function renderPrompt(text: string, capacity: number, keyboard: InlineKeyboard): Frame[] {
  if (text === '') return [];
  return [{ markdown: fitInlineTags(text, capacity), keyboard }];
}
