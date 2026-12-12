import { callbackButton } from "./button-utils.js";
/** 把审批请求渲染成 QQ 文本（含被 gate 的命令回显） */
export function buildApprovalText(request, command) {
    const lines = [];
    // 标题用加粗行（与问答卡片一致，不用 markdown 标题，避免字号被放大），标题后留一个空行。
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
 * 构建审批键盘：两按钮（允许一次 / 拒绝），button_data 只带决策。
 *
 * dsh 审批协议 outcome 是闭合集合（allowed-once/rejected/cancelled/unavailable），
 * 无 allow-always，因此只提供两个按钮。请求 id 由 Ask 注入，旧卡片点击找不到请求。
 */
export function buildApprovalKeyboard() {
    const allow = callbackButton({
        id: 'approval-allow',
        label: '✅ 允许一次',
        visitedLabel: '✓ 已允许',
        data: { t: 'approval', d: 'allow' },
    });
    const deny = callbackButton({
        id: 'approval-deny',
        label: '❌ 拒绝',
        visitedLabel: '✓ 已拒绝',
        style: 0,
        data: { t: 'approval', d: 'deny' },
    });
    return { content: { rows: [{ buttons: [allow, deny] }] } };
}
//# sourceMappingURL=approval-renderer.js.map