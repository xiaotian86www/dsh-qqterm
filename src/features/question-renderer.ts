/**
 * QQ 问答的文本渲染与选项映射（纯函数，便于单测）。
 *
 * 逐题渲染：一次只渲染一个问题（多题时由状态机逐题推进）。
 */
import type { AskOption } from '../ports.ts';
import type { UserQuestion } from './question-channel.ts';
import { sessionReplyLink } from '../transport/session-source.ts';

/** 把题目选项映射成 Ask 的选项；按钮形态与编号由 Ask 决定。 */
export function questionOptions(question: UserQuestion): AskOption[] {
  return (question.options ?? []).map((option) => ({
    label: option.label,
    value: option.label,
    visitedLabel: '✓ 已选',
  }));
}

/** 把单个问题渲染成 QQ 文本 */
export function formatQuestion(
  question: UserQuestion,
  withButtons: boolean,
  sessionId?: string,
): string {
  const lines: string[] = [];

  // 标题行：与其他卡片一样先给「图标 + 是什么」，避免整条消息看起来像模型正文；
  // header 是宿主给的主题，有就拿来当标题，没有就用通用的。
  // 用加粗行而不是 markdown 标题，避免 QQ 端字号被放大；标题后保留一个空行。
  const header = question.header?.trim();
  lines.push(`**❓ ${header ? header : '需要你的回答'}**`, '');

  const opts = question.options ?? [];
  const multi = question.multiSelect === true;

  // 问题行：多选标记前置，用户第一眼就知道作答方式
  const body = question.question.trim();
  lines.push(multi ? `${body}（可多选）` : body);

  // 选项列表：保留完整 label + description（按钮 label 截断时 description 靠正文展示）
  opts.forEach((o, i) => {
    lines.push(`${i + 1}. ${o.label}${o.description ? ` · ${o.description}` : ''}`);
  });

  // 底部动作：有按钮时提示点按钮，并给「直接回复」入口；没有按钮时只给「回答」入口，
  // 不写提示。入口不区分是否当前会话；提问卡始终不给「切换」——答案走 /to 直达会话。
  // 卡片里已经有选项按钮，行内链接只补兜底入口，不套消息那套尾部链接行。
  if (withButtons) {
    const link = sessionId === undefined
      ? undefined
      : sessionReplyLink(sessionId, '直接回复');
    lines.push('', link === undefined
      ? '> 👇 点击下方按钮选择 · 或者直接回复'
      : `👇 点击下方按钮选择 · 或者${link}`);
  } else if (sessionId !== undefined) {
    lines.push('', sessionReplyLink(sessionId, '回答'));
  }

  return lines.join('\n');
}
