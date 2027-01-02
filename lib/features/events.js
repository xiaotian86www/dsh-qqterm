/** 功能层消费的中性会话事件；宿主事件词表只在适配层出现。 */
export function extractTurnError(reason) {
    if (reason.kind !== 'error')
        return undefined;
    return {
        code: reason.error?.code ?? 'UNKNOWN',
        message: reason.error?.message ?? 'unknown error',
    };
}
//# sourceMappingURL=events.js.map