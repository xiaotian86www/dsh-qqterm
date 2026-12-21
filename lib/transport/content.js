// 卡片不切分：切开会把按钮与正文拆开。
import { fitInlineTags } from "./chunker.js";
import { splitForLimit } from "./markdown-chunk.js";
export function renderText(text, capacity) {
    if (text === '')
        return [];
    return splitForLimit(fitInlineTags(text, capacity), capacity).map((markdown) => ({ markdown }));
}
export function renderPrompt(text, capacity, keyboard) {
    if (text === '')
        return [];
    return [{ markdown: fitInlineTags(text, capacity), keyboard }];
}
//# sourceMappingURL=content.js.map