// 卡片不切分：切开会把按钮与正文拆开。
import { fitInlineTags } from './chunker.ts';
import { splitForLimit } from './markdown-chunk.ts';

/** 平台按钮载荷：投递层原样透传，不解释其结构。 */
export type Keyboard = unknown;

export interface Frame {
  readonly markdown: string;
  readonly keyboard?: Keyboard;
}

export function renderText(text: string, capacity: number): Frame[] {
  if (text === '') return [];
  return splitForLimit(fitInlineTags(text, capacity), capacity).map((markdown) => ({ markdown }));
}

export function renderPrompt(text: string, capacity: number, keyboard: Keyboard): Frame[] {
  if (text === '') return [];
  return [{ markdown: fitInlineTags(text, capacity), keyboard }];
}
