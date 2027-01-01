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
export function formatRelativeFutureTime(ts) {
    if (!ts)
        return '—';
    const diff = ts - Date.now();
    if (diff <= 0)
        return '已到期';
    if (diff < 60_000)
        return `${Math.floor(diff / 1000)}s 后`;
    if (diff < 3_600_000)
        return `${Math.floor(diff / 60_000)}m 后`;
    if (diff < 86_400_000) {
        const hours = Math.floor(diff / 3_600_000);
        const minutes = Math.floor((diff % 3_600_000) / 60_000);
        return minutes > 0 ? `${hours}h${minutes}m 后` : `${hours}h 后`;
    }
    const days = Math.floor(diff / 86_400_000);
    const hours = Math.floor((diff % 86_400_000) / 3_600_000);
    return hours > 0 ? `${days}d${hours}h 后` : `${days}d 后`;
}
//# sourceMappingURL=time.js.map