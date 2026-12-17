/**
 * 格式化相对时间
 */
export function formatRelativeTime(ts) {
    if (!ts)
        return '—';
    const diff = Date.now() - ts;
    if (diff < 60_000)
        return `${Math.floor(diff / 1000)}s 前`;
    if (diff < 3_600_000)
        return `${Math.floor(diff / 60_000)}m 前`;
    if (diff < 86_400_000)
        return `${Math.floor(diff / 3_600_000)}h 前`;
    return `${Math.floor(diff / 86_400_000)}d 前`;
}
//# sourceMappingURL=time.js.map