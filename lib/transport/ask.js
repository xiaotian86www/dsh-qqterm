import { errorMessage } from "../shared/utils.js";
/** QQ 按钮 label 有长度限制，超长截断（正文保留完整文本；按钮越窄能显示的字越少） */
const BUTTON_LABEL_MAX = 10;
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
/** 把请求 id 与选项下标写进按钮 data：点击时只靠它配对 */
function buildKeyboard(options, id) {
    const rows = options.map((option, index) => ({
        buttons: [{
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
            }],
    }));
    return { content: { rows } };
}
const NUMBER_LIST = /^[0-9０-９]+(?:[\s,，、;；/]+[0-9０-９]+)*$/;
function parseText(pending, text) {
    const content = text.trim();
    if (content === '')
        return undefined;
    const options = pending.options;
    if (options.length === 0)
        return { values: [], custom: content };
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
        const values = numbers.map((number) => options[number - 1]?.value);
        if (values.some((value) => value === undefined))
            return undefined;
        return { values: [...new Set(values)] };
    }
    return undefined;
}
export function createAsk(options) {
    const { sendCard, logger, isOwner } = options;
    const byId = new Map();
    const bySlot = new Map();
    let seq = 0;
    const settle = (pending, response) => {
        if (byId.get(pending.id) !== pending)
            return;
        if (pending.timer !== undefined)
            clearTimeout(pending.timer);
        byId.delete(pending.id);
        bySlot.delete(pending.slot);
        pending.resolve(response);
    };
    const cancelWhere = (predicate) => {
        for (const pending of [...byId.values()]) {
            if (predicate(pending))
                settle(pending, { state: 'cancelled' });
        }
    };
    const dispatch = async (pending) => {
        let result;
        try {
            result = await sendCard(pending.sessionId, pending.markdown, pending.keyboard, pending.ttlMs);
        }
        catch (err) {
            logger.warn(`qqterm: ask send failed sessionId=${pending.sessionId ?? '-'}: ${errorMessage(err)}`);
            pending.onDispatch?.({ accepted: false, reason: 'transient' });
            settle(pending, { state: 'dropped', reason: 'transient' });
            return;
        }
        pending.onDispatch?.(result);
        if (!result.accepted)
            settle(pending, { state: 'dropped', reason: result.reason });
    };
    return {
        ask: (sessionId, markdown, options, multiSelect, onDispatch, ttlMs) => {
            const list = options ?? [];
            const slot = sessionId ?? '';
            const previous = bySlot.get(slot);
            if (previous !== undefined)
                settle(previous, { state: 'cancelled' });
            seq += 1;
            const id = `a${Date.now().toString(36)}${seq.toString(36)}`;
            let resolve;
            const answer = new Promise((r) => {
                resolve = r;
            });
            const pending = {
                id,
                ...(sessionId === undefined ? {} : { sessionId }),
                slot,
                markdown,
                ...(list.length === 0 || multiSelect ? {} : { keyboard: buildKeyboard(list, id) }),
                options: list,
                multiSelect,
                ...(ttlMs === undefined ? {} : { ttlMs }),
                ...(onDispatch === undefined ? {} : { onDispatch }),
                resolve,
            };
            byId.set(id, pending);
            bySlot.set(slot, pending);
            if (ttlMs !== undefined && ttlMs > 0) {
                pending.timer = setTimeout(() => settle(pending, { state: 'timeout' }), ttlMs);
                pending.timer.unref?.();
            }
            void dispatch(pending);
            return answer;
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
        answerText: (sessionId, text) => {
            const pending = bySlot.get(sessionId);
            if (pending === undefined)
                return false;
            const answer = parseText(pending, text);
            if (answer === undefined)
                return false;
            settle(pending, { state: 'answered', answer });
            return true;
        },
        replay: async (sessionId) => {
            const pending = bySlot.get(sessionId);
            if (pending === undefined)
                return 'absent';
            const result = await sendCard(pending.sessionId, pending.markdown, pending.keyboard, pending.ttlMs);
            if (!result.accepted)
                throw new Error(`undelivered (${result.reason})`);
            return 'sent';
        },
        cancel: (sessionId) => {
            const slot = sessionId ?? '';
            const pending = bySlot.get(slot);
            if (pending !== undefined)
                settle(pending, { state: 'cancelled' });
        },
        dispose: () => {
            cancelWhere(() => true);
        },
    };
}
//# sourceMappingURL=ask.js.map