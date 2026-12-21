import type { AskOption } from './ports.ts';
import type { UserQuestion } from './question-channel.ts';
import { sessionReplyLink } from './session-source.ts';

/** 映射题目选项；按钮形态与编号由投递层决定。 */
export function questionOptions(question: UserQuestion): AskOption[] {
  return (question.options ?? []).map((option) => ({
    label: option.label,
    value: option.label,
    visitedLabel: '✓ 已选',
  }));
}

export function formatQuestion(
  question: UserQuestion,
  withButtons: boolean,
  sessionId?: string,
): string {
  const lines: string[] = [];

  // 标题用加粗行而非 markdown 标题：QQ 会放大标题字号，整条消息更像模型正文。
  const header = question.header?.trim();
  lines.push(`**❓ ${header ? header : '需要你的回答'}**`, '');

  const opts = question.options ?? [];
  const multi = question.multiSelect === true;

  const body = question.question.trim();
  lines.push(multi ? `${body}（可多选）` : body);

  // 正文保留完整 label 与 description：按钮 label 会截断，详情靠正文展示
  opts.forEach((o, i) => {
    lines.push(`${i + 1}. ${o.label}${o.description ? ` · ${o.description}` : ''}`);
  });

  // 提问不给「切换」入口；行内链接只补作答入口，不套普通消息的尾部动作行。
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
