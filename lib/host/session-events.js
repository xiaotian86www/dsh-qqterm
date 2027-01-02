function objectOf(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}
function meta(raw) {
    return {
        ...(typeof raw.seq === 'number' ? { seq: raw.seq } : {}),
        ...(typeof raw.time === 'number' ? { time: raw.time } : {}),
    };
}
function messageOf(raw, data) {
    return objectOf(data.message) ?? objectOf(raw.message);
}
function messageText(message) {
    const content = message?.content;
    if (!Array.isArray(content))
        return '';
    const parts = [];
    for (const rawBlock of content) {
        const block = objectOf(rawBlock);
        if (block?.type === 'text' && typeof block.text === 'string')
            parts.push(block.text);
    }
    return parts.join('\n').trim();
}
function usageOf(raw) {
    const usage = objectOf(raw);
    if (usage === undefined)
        return undefined;
    const result = {};
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']) {
        const value = usage[key];
        if (typeof value === 'number')
            result[key] = value;
    }
    return result;
}
function failureOf(raw) {
    const failure = objectOf(raw);
    if (failure === undefined)
        return undefined;
    if (typeof failure.code !== 'string' && typeof failure.message !== 'string')
        return undefined;
    return {
        code: typeof failure.code === 'string' ? failure.code : 'UNKNOWN',
        message: typeof failure.message === 'string' ? failure.message : '',
    };
}
export function toSessionEvent(raw) {
    const data = objectOf(raw.data) ?? {};
    const base = meta(raw);
    const type = typeof raw.type === 'string' ? raw.type : '';
    switch (type) {
        case 'user/message': {
            const message = messageOf(raw, data);
            return {
                ...base,
                kind: 'user-message',
                text: messageText(message),
                append: raw.surfaceOp === 'append' || data.surfaceOp === 'append',
            };
        }
        case 'assistant/message': {
            const message = messageOf(raw, data);
            const content = message?.content;
            if (!Array.isArray(content))
                return { ...base, kind: 'other' };
            const usage = usageOf(data.usage);
            return {
                ...base,
                kind: 'assistant-message',
                content: content,
                ...(usage === undefined ? {} : { usage }),
            };
        }
        case 'tool/call': {
            const callId = data.callId;
            const name = data.name;
            if (typeof callId !== 'string' || callId === '' || typeof name !== 'string' || name === '') {
                return { ...base, kind: 'other' };
            }
            return {
                ...base,
                kind: 'tool-call',
                callId,
                name,
                arguments: typeof data.arguments === 'string' ? data.arguments : '',
            };
        }
        case 'tool/result': {
            const message = objectOf(data.message);
            const source = objectOf(message?.source);
            const callId = source?.callId ?? data.callId;
            if (typeof callId !== 'string' || callId === '')
                return { ...base, kind: 'other' };
            const error = objectOf(data.error);
            const validError = error !== undefined
                && typeof error.name === 'string'
                && typeof error.code === 'string';
            return {
                ...base,
                kind: 'tool-result',
                callId,
                ...(validError ? { error: { name: error.name, code: error.code } } : {}),
                raw: data,
            };
        }
        case 'turn/start':
            return { ...base, kind: 'turn-start' };
        case 'turn/end': {
            const reason = objectOf(data.reason);
            return { ...base, kind: 'turn-end', reason: reason ?? {} };
        }
        case 'step/start':
            return {
                ...base,
                kind: 'step-start',
                ...(typeof data.step === 'number' ? { step: data.step } : {}),
            };
        case 'request/context':
            return {
                ...base,
                kind: 'request-context',
                ...(typeof data.contextWindow === 'number' ? { contextWindow: data.contextWindow } : {}),
                ...(typeof data.provider === 'string' ? { provider: data.provider } : {}),
                ...(typeof data.model === 'string' ? { model: data.model } : {}),
            };
        case 'llm/retry': {
            const retry = data.retry;
            if (typeof retry !== 'number' || retry <= 0)
                return { ...base, kind: 'other' };
            const failure = failureOf(data.failure);
            return {
                ...base,
                kind: 'retry',
                retry,
                ...(typeof data.maxRetries === 'number' ? { maxRetries: data.maxRetries } : {}),
                provider: typeof data.provider === 'string' ? data.provider : '',
                ...(typeof data.delayMs === 'number' ? { delayMs: data.delayMs } : {}),
                ...(failure === undefined ? {} : { failure }),
            };
        }
        case 'llm/retry-started':
            return { ...base, kind: 'retry-started' };
        case 'agent/inbox/spliced':
            return { ...base, kind: 'inbox-spliced' };
        case 'session/title':
            return {
                ...base,
                kind: 'session-title',
                title: typeof data.title === 'string' ? data.title : '',
            };
        default:
            return { ...base, kind: 'other' };
    }
}
//# sourceMappingURL=session-events.js.map