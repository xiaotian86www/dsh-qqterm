import { takeSessionPrefix } from "./session-cwd.js";
import { openTargetSession } from "./sessions.js";
export function splitSettingsInput(raw) {
    const prefix = takeSessionPrefix(raw);
    if (prefix === undefined)
        return { rest: raw, prefix: '' };
    return { rest: prefix.rest, target: prefix.target, prefix: `${prefix.target} ` };
}
export async function openSettingsTarget(manager, target, verb) {
    if (target === undefined)
        return { ok: true };
    const opened = await openTargetSession(manager, target, verb);
    if (!opened.ok)
        return { ok: false, text: opened.text };
    return { ok: true, sessionId: opened.record.sessionId };
}
//# sourceMappingURL=settings-session.js.map