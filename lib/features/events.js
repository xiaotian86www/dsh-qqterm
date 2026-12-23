/** dsh session/event → 强类型事件；未知类型或关键字段缺失时返回 undefined。 */
function parseRetryFailure(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        return undefined;
    const { code, message } = raw;
    if (typeof code !== 'string' && typeof message !== 'string')
        return undefined;
    return {
        code: typeof code === 'string' ? code : 'UNKNOWN',
        message: typeof message === 'string' ? message : '',
    };
}
export function parseEvent(raw) {
    switch (raw.type) {
        case 'assistant/message': {
            const message = raw.data.message;
            if (message === undefined || !Array.isArray(message.content))
                return undefined;
            return { type: 'assistant/message', content: message.content };
        }
        case 'tool/call': {
            const data = raw.data;
            if (!data.callId || !data.name)
                return undefined;
            return { type: 'tool/call', callId: data.callId, name: data.name, arguments: data.arguments ?? '' };
        }
        case 'tool/result': {
            const data = raw.data;
            const callId = data.message?.source?.callId;
            if (!callId)
                return undefined;
            return { type: 'tool/result', callId, error: data.error, raw: raw.data };
        }
        case 'turn/end': {
            const reason = raw.data.reason ?? {};
            return { type: 'turn/end', reason };
        }
        case 'llm/retry': {
            const data = raw.data;
            if (typeof data.retry !== 'number' || data.retry <= 0)
                return undefined;
            const failure = parseRetryFailure(data.failure);
            return {
                type: 'llm/retry',
                retry: data.retry,
                ...(typeof data.maxRetries === 'number' ? { maxRetries: data.maxRetries } : {}),
                provider: typeof data.provider === 'string' ? data.provider : '',
                ...(typeof data.delayMs === 'number' ? { delayMs: data.delayMs } : {}),
                ...(failure !== undefined ? { failure } : {}),
            };
        }
        default:
            return undefined;
    }
}
export function extractTurnError(reason) {
    if (reason.kind !== 'error')
        return undefined;
    return {
        code: reason.error?.code ?? 'UNKNOWN',
        message: reason.error?.message ?? 'unknown error',
    };
}
//# sourceMappingURL=events.js.map