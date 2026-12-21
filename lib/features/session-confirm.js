import { errorMessage } from "../errors.js";
import { PendingRegistry } from "./pending-registry.js";
const CONFIRM_KEY = 'confirm';
function confirmText(action) {
    // 标题用加粗行而非 markdown 标题：QQ 端 `###` 会放大字号，整条消息更像模型正文。
    const [title, body] = action === 'reset-all'
        ? ['**⚠️ 确认重置全部会话**', '全部会话都会停止。']
        : ['**⚠️ 确认重置会话**', '当前会话会停止。'];
    return [title, '', body, '', '> 👇 点「确认」继续'].join('\n');
}
export function buildConfirmOptions() {
    return [
        { label: '✅ 确认', value: 'yes', visitedLabel: '✓ 已确认' },
        { label: '❌ 取消', value: 'no', visitedLabel: '✓ 已取消', danger: true },
    ];
}
export class SessionConfirmChannel {
    /** 只保留最新一张确认卡：新卡顶替旧卡 */
    pending = new PendingRegistry();
    outbound;
    logger;
    constructor(outbound, logger) {
        this.outbound = outbound;
        this.logger = logger;
    }
    /** 发确认卡；卡片没送到时回执并放弃动作（失败不能退回「直接执行」）。 */
    offer(request) {
        this.cancelPending();
        const entry = {
            action: request.action,
            run: request.run,
        };
        this.pending.set(CONFIRM_KEY, entry);
        const handle = this.outbound.ask({
            markdown: confirmText(request.action),
            options: buildConfirmOptions(),
            multiSelect: false,
            allowCustom: false,
        });
        entry.handle = handle;
        void handle.response.then((response) => {
            // 旧卡被新卡顶替 / 会话释放 / 卸载：终态已由那条路径处理
            if (this.pending.get(CONFIRM_KEY) !== entry)
                return;
            this.pending.delete(CONFIRM_KEY);
            if (response.state === 'not-asked') {
                this.logger.warn('qqterm: session confirm card not delivered');
                this.reply('⚠️ 确认卡片没能发出');
                return;
            }
            if (response.state !== 'answered')
                return;
            if (response.answer.values[0] === 'no') {
                this.reply('✅ 已取消');
                return;
            }
            void this.execute(entry);
        });
    }
    /** 新卡顶替、会话释放、渠道回退或卸载时取消当前确认 */
    cancelPending() {
        this.pending.remove(CONFIRM_KEY);
    }
    async execute(pending) {
        try {
            this.reply(await pending.run());
        }
        catch (err) {
            const message = errorMessage(err);
            this.logger.error(`qqterm: session confirm action failed: ${message}`);
            this.reply(`❌ 操作失败: ${message}`);
        }
    }
    reply(text) {
        this.outbound.text(text);
    }
}
//# sourceMappingURL=session-confirm.js.map