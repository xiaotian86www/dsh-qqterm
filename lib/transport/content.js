import { fitInlineTags, splitForLimit } from "./chunker.js";
/** 一段可切分的正文：空内容得到空数组 */
export function renderText(text, capacity) {
    if (text === '')
        return [];
    return splitForLimit(fitInlineTags(text, capacity), capacity).map((markdown) => ({ markdown }));
}
/** 一张卡：一条消息，键盘必填、不可切分 */
export function renderPrompt(text, capacity, keyboard) {
    if (text === '')
        return [];
    return [{ markdown: fitInlineTags(text, capacity), keyboard }];
}
//# sourceMappingURL=content.js.map