const EFFORT_LABELS = {
    off: '关闭',
    none: '关闭',
    minimal: '最低',
    low: '低',
    medium: '中',
    mid: '中',
    high: '高',
    max: '最高',
    xhigh: '极高',
};
export function effortLabel(effort) {
    return EFFORT_LABELS[effort.id] ?? effort.name;
}
//# sourceMappingURL=effort-label.js.map