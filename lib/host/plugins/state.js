/** 校验检查结果：形状不对当作「还没查过」，列表不显示版本箭头 */
export function parsePluginUpdateCache(parsed) {
    if (parsed === undefined)
        return undefined;
    if (parsed === null || typeof parsed !== 'object')
        return undefined;
    const raw = parsed.versions;
    if (typeof raw !== 'object' || raw === null)
        return undefined;
    const versions = {};
    for (const [name, version] of Object.entries(raw)) {
        if (typeof version === 'string' && version !== '')
            versions[name] = version;
    }
    const checkedAt = parsed.checkedAt;
    return { checkedAt: typeof checkedAt === 'number' ? checkedAt : 0, versions };
}
/** 校验操作状态：形状不对当作没有记录，不让排障信息挡住主流程 */
export function parsePluginOpState(parsed) {
    if (parsed === null || typeof parsed !== 'object')
        return undefined;
    const raw = parsed;
    const action = raw.action;
    if (action !== 'install' && action !== 'update' && action !== 'enable' && action !== 'disable')
        return undefined;
    if (raw.phase !== undefined && raw.phase !== 'done' && raw.phase !== 'failed')
        return undefined;
    return {
        ...raw,
        action,
        target: typeof raw.target === 'string' ? raw.target : '',
        phase: raw.phase,
        startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
    };
}
//# sourceMappingURL=state.js.map