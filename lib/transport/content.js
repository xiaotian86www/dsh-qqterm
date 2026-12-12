import { fitInlineTags, splitForLimit } from "./chunker.js";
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