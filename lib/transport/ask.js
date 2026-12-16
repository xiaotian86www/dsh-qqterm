import { errorMessage } from "../features/shared/utils.js";
import { dropText } from "./delivery.js";
/** QQ 按钮 label 有长度限制，超长截断（正文保留完整文本） */
const BUTTON_LABEL_MAX = 10;
/** 一行按钮的文字宽度（半角为单位）：约 10 个汉字；两个按钮并排时按合计宽度判断 */
const BUTTON_ROW_WIDTH = 20;
/** 一行最多两个：再多每个按钮分到的宽度会小到读不清 */
const MAX_BUTTONS_PER_ROW = 2;
/** 全角（汉字 / 假名 / 全角符号）与 emoji 占两个半角 */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|[\u{1f000}-\u{1faff}\u{2600}-\u{27bf}]/u;
function displayWidth(text) {
    let width = 0;
    for (const char of text) {
        const code = char.codePointAt(0) ?? 0;
        // 组合符号与变体选择符不占位
        if (code === 0x200d || code === 0xfe0e || code === 0xfe0f)
            continue;
        if (code >= 0x300 && code <= 0x36f)
            continue;
        width += WIDE.test(char) ? 2 : 1;
    }
    return width;
}
function buttonLabel(text) {
    const s = text.trim();
    return s.length > BUTTON_LABEL_MAX ? s.slice(0, BUTTON_LABEL_MAX - 1) + '…' : s;
}
function parseButton(raw) {
    try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object')
            return undefined;
        return parsed;
    }
    catch {
        return undefined;
    }
}
/** 请求 id 与选项下标只写进按钮 data：点击时只靠它配对 */
function buttonOf(option, index, id) {
    return {
        id: `ask-${index}`,
        render_data: {
            label: buttonLabel(option.label),
            visited_label: option.visitedLabel ?? '✓ 已选',
            style: option.danger === true ? 0 : 1,
        },
        action: {
            type: 1,
            permission: { type: 2 },
            click_limit: 1,
            data: JSON.stringify({ a: id, i: index }),
        },
    };
}
/** 按钮按行等分宽度：两个 label 合计放得进一行才并排，否则各占一行。 */
function buildKeyboard(options, id) {
    const rows = [];
    let buttons = [];
    let width = 0;
    for (const [index, option] of options.entries()) {
        const button = buttonOf(option, index, id);
        const labelWidth = displayWidth(button.render_data.label);
        if (buttons.length > 0
            && (buttons.length >= MAX_BUTTONS_PER_ROW || width + labelWidth > BUTTON_ROW_WIDTH)) {
            rows.push({ buttons });
            buttons = [];
            width = 0;
        }
        buttons.push(button);
        width += labelWidth;
    }
    if (buttons.length > 0)
        rows.push({ buttons });
    return { content: { rows } };
}
const NUMBER_LIST = /^[0-9０-９]+(?:[\s,，、;；/]+[0-9０-９]+)*$/;
function parseText(pending, text) {
    const content = text.trim();
    if (content === '')
        return undefined;
    const options = pending.options;
    if (options.length > 0) {
        // 带选项时只认编号或完整 label；认不出就继续等，避免一句无关文本把审批结算掉。
        const normalized = content.toLowerCase();
        const labels = options.filter((option) => option.label.trim().toLowerCase() === normalized);
        if (labels.length > 0)
            return { values: labels.map((option) => option.value) };
        if (NUMBER_LIST.test(content)) {
            const numbers = content
                .split(/[\s,，、;；/]+/)
                .map((part) => Number(part.replace(/[０-９]/g, (char) => String(char.charCodeAt(0) - 0xff10))));
            if (!pending.multiSelect && numbers.length > 1)
                return undefined;
            const ordered = [...new Set(numbers)].sort((a, b) => a - b);
            const values = ordered.map((number) => options[number - 1]?.value);
            if (values.some((value) => value === undefined))
                return undefined;
            return { values: values };
        }
    }
    // 认不出时是否接受自由文本由这道题自己声明；带选项也不会因此变出 custom。
    return pending.allowCustom ? { values: [], custom: content } : undefined;
}
export function createAsk(options) {
    const { sendCard, sendText, logger, isOwner } = options;
    const byId = new Map();
    let seq = 0;
    const settle = (pending, response) => {
        if (byId.get(pending.id) !== pending)
            return;
        if (pending.timer !== undefined)
            clearTimeout(pending.timer);
        byId.delete(pending.id);
        pending.resolve(response);
    };
    const cancelWhere = (predicate) => {
        for (const pending of [...byId.values()]) {
            if (predicate(pending))
                settle(pending, { state: 'cancelled' });
        }
    };
    const settledFromDrop = (pending, reason) => {
        settle(pending, reason === 'expired' ? { state: 'timeout' } : { state: 'not-asked' });
    };
    const dispatch = async (pending) => {
        let dropped;
        try {
            dropped = await sendCard(pending.markdown, pending.keyboard, pending.ttlMs, (reason) => settledFromDrop(pending, reason));
        }
        catch (err) {
            logger.warn(`qqterm: ask send failed sessionId=${pending.sessionId ?? '-'}: ${errorMessage(err)}`);
            settle(pending, { state: 'not-asked' });
            return;
        }
        if (dropped !== undefined)
            settledFromDrop(pending, dropped);
    };
    const replay = (pending) => {
        void (async () => {
            let dropped;
            try {
                dropped = await sendCard(pending.markdown, pending.keyboard, pending.ttlMs, (reason) => settledFromDrop(pending, reason));
            }
            catch (err) {
                logger.warn(`qqterm: ask replay failed sessionId=${pending.sessionId ?? '-'}: ${errorMessage(err)}`);
                sendText('❌ 回放失败：卡片没能发出');
                return;
            }
            if (dropped !== undefined) {
                logger.warn(`qqterm: ask replay dropped sessionId=${pending.sessionId ?? '-'} reason=${dropped}`);
                sendText(`❌ 回放失败：${dropText(dropped)}`);
            }
        })();
    };
    return {
        ask: ({ sessionId, markdown, options, multiSelect = false, allowCustom, ttlMs }) => {
            const list = options ?? [];
            seq += 1;
            const id = `a${Date.now().toString(36)}${seq.toString(36)}`;
            let resolve;
            const answer = new Promise((r) => {
                resolve = r;
            });
            const pending = {
                id,
                ...(sessionId === undefined ? {} : { sessionId }),
                markdown,
                ...(list.length === 0 || multiSelect ? {} : { keyboard: buildKeyboard(list, id) }),
                options: list,
                multiSelect,
                allowCustom,
                ...(ttlMs === undefined ? {} : { ttlMs }),
                resolve,
            };
            byId.set(id, pending);
            if (ttlMs !== undefined && ttlMs > 0) {
                pending.timer = setTimeout(() => settle(pending, { state: 'timeout' }), ttlMs);
                pending.timer.unref?.();
            }
            void dispatch(pending);
            return {
                response: answer,
                submit: (text) => {
                    if (byId.get(id) !== pending)
                        return false;
                    const content = text.trim();
                    if (content === '')
                        return false;
                    const parsed = parseText(pending, content);
                    if (parsed === undefined) {
                        // 只可能是这道题不允许自由文本且文本认不出：回绝这条输入，题目继续等。
                        sendText('❌ 这个问题不支持文本回答');
                        return true;
                    }
                    settle(pending, { state: 'answered', answer: parsed });
                    return true;
                },
                abandon: () => {
                    settle(pending, { state: 'cancelled' });
                },
                replay: () => {
                    if (byId.get(id) !== pending)
                        return;
                    replay(pending);
                },
            };
        },
        handleButton: (raw, clicker) => {
            if (!isOwner(clicker))
                return false;
            const data = parseButton(raw);
            if (data === undefined || typeof data.a !== 'string' || typeof data.i !== 'number')
                return false;
            const pending = byId.get(data.a);
            if (pending === undefined)
                return false;
            const option = pending.options[data.i];
            if (option === undefined)
                return false;
            settle(pending, { state: 'answered', answer: { values: [option.value] } });
            return true;
        },
        dispose: () => {
            cancelWhere(() => true);
        },
    };
}
//# sourceMappingURL=ask.js.map