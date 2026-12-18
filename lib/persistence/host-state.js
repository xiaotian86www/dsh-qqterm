function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isOptionalString(value) {
    return value === undefined || typeof value === 'string';
}
/** 校验检查结果：形状不对当作「还没查过」，列表不显示版本箭头 */
export function parsePluginUpdateCache(parsed) {
    if (!isRecord(parsed))
        return undefined;
    const { checkedAt, versions: rawVersions } = parsed;
    if (typeof checkedAt !== 'number' || !Number.isFinite(checkedAt))
        return undefined;
    if (!isRecord(rawVersions))
        return undefined;
    const entries = Object.entries(rawVersions);
    if (entries.some(([, version]) => typeof version !== 'string' || version === ''))
        return undefined;
    return { checkedAt, versions: Object.fromEntries(entries) };
}
/** 校验操作状态：形状不对当作没有记录，不让排障信息挡住主流程 */
export function parsePluginOpState(parsed) {
    if (!isRecord(parsed))
        return undefined;
    const { action, phase, startedAt, target, notify, name, version, from, to, application, code, error, pendingBuilds, rolledBack, upToDate } = parsed;
    if (action !== 'install' && action !== 'update' && action !== 'enable' && action !== 'disable')
        return undefined;
    if (phase !== undefined && phase !== 'done' && phase !== 'failed')
        return undefined;
    if (typeof startedAt !== 'number' || !Number.isFinite(startedAt))
        return undefined;
    if (typeof target !== 'string')
        return undefined;
    if (notify !== undefined && notify !== true)
        return undefined;
    if (!isOptionalString(name) || !isOptionalString(version) || !isOptionalString(from) || !isOptionalString(to)
        || !isOptionalString(application) || !isOptionalString(code) || !isOptionalString(error))
        return undefined;
    if (pendingBuilds !== undefined
        && (!Array.isArray(pendingBuilds) || pendingBuilds.some((item) => typeof item !== 'string')))
        return undefined;
    if (rolledBack !== undefined && typeof rolledBack !== 'boolean')
        return undefined;
    if (upToDate !== undefined && typeof upToDate !== 'boolean')
        return undefined;
    return {
        action,
        startedAt,
        target,
        ...(phase === undefined ? {} : { phase }),
        ...(notify === undefined ? {} : { notify }),
        ...(name === undefined ? {} : { name }),
        ...(version === undefined ? {} : { version }),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(application === undefined ? {} : { application }),
        ...(code === undefined ? {} : { code }),
        ...(error === undefined ? {} : { error }),
        ...(pendingBuilds === undefined ? {} : { pendingBuilds: [...pendingBuilds] }),
        ...(rolledBack === undefined ? {} : { rolledBack }),
        ...(upToDate === undefined ? {} : { upToDate }),
    };
}
/** 校验重载状态：形状不对当作没有记录，不让排障信息挡住重载主流程 */
export function parseReloadState(parsed) {
    if (!isRecord(parsed))
        return undefined;
    const { phase, startedAt, notify, replaced, restartReason, error } = parsed;
    if (phase !== undefined && phase !== 'done' && phase !== 'failed')
        return undefined;
    if (typeof startedAt !== 'number' || !Number.isFinite(startedAt))
        return undefined;
    if (notify !== undefined && notify !== true)
        return undefined;
    if (replaced !== undefined
        && (!Array.isArray(replaced) || replaced.some((item) => typeof item !== 'string')))
        return undefined;
    if (!isOptionalString(restartReason) || !isOptionalString(error))
        return undefined;
    return {
        startedAt,
        ...(phase === undefined ? {} : { phase }),
        ...(notify === undefined ? {} : { notify }),
        ...(replaced === undefined ? {} : { replaced: [...replaced] }),
        ...(restartReason === undefined ? {} : { restartReason }),
        ...(error === undefined ? {} : { error }),
    };
}
//# sourceMappingURL=host-state.js.map