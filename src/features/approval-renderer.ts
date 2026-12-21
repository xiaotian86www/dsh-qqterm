import type { AskOption } from './ports.ts';
import type { ApprovalRequest } from './approval-channel.ts';

export function buildApprovalText(request: ApprovalRequest, command?: string): string {
  const lines: string[] = [];
  // 标题用加粗行而非 markdown 标题（QQ 会放大标题字号）；标题后留空行。
  lines.push('**🔐 执行审批**', '');
  lines.push(`🔧 工具: ${request.toolName}`);
  if (command) {
    lines.push('');
    lines.push('```');
    lines.push(command);
    lines.push('```');
  }
  if (request.reason) {
    lines.push('');
    lines.push(`📝 ${request.reason}`);
  }
  lines.push('');
  lines.push('> 👇 点击下方按钮确认是否允许执行');
  return lines.join('\n');
}

/**
 * dsh 审批协议 outcome 是闭合集合，没有 allow-always，所以只有允许一次 / 拒绝两个按钮。
 */
export function buildApprovalOptions(): AskOption[] {
  return [
    { label: '✅ 允许一次', value: 'allow', visitedLabel: '✓ 已允许' },
    { label: '❌ 拒绝', value: 'deny', visitedLabel: '✓ 已拒绝', danger: true },
  ];
}
