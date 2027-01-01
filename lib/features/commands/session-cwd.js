import { statSync } from 'node:fs';
import { errorMessage } from "../../errors.js";
import { sessionTargetLabel } from "../session-source.js";
export function takeSessionPrefix(raw) {
    const match = /^\s*s:(\S+)(?:\s+([\s\S]*))?$/.exec(raw);
    if (match === null)
        return undefined;
    return { target: `s:${match[1]}`, rest: match[2] ?? '' };
}
/** 解析会话目标并取它此刻可用的工作目录；失败给出可直接发送的回执 */
export async function resolveSessionDirectory(manager, target, logger, command) {
    if (!(manager.isSessionFeatureEnabled?.() ?? true))
        return { ok: false, text: '⚠️ 会话功能已关闭' };
    let resolved;
    try {
        resolved = await manager.resolveSessionTarget(target);
    }
    catch (err) {
        logger?.warn(`/${command} 解析会话目标失败: ${errorMessage(err)}`);
        return { ok: false, text: `❌ 读取会话失败: ${errorMessage(err)}` };
    }
    if (!resolved.ok)
        return { ok: false, text: `⚠️ ${resolved.error}` };
    const { sessionId, title } = resolved.target;
    const label = sessionTargetLabel(sessionId, title);
    let directory;
    try {
        directory = await manager.directoryForSession(sessionId);
    }
    catch (err) {
        logger?.warn(`/${command} 读取会话目录失败: ${errorMessage(err)}`);
    }
    if (directory === undefined || directory === '') {
        return { ok: false, text: `⚠️ 读不到这个会话的工作目录: ${label}` };
    }
    try {
        if (statSync(directory).isDirectory())
            return { ok: true, directory, sessionId };
    }
    catch {
    }
    return { ok: false, text: `⚠️ 读不到这个会话的工作目录: ${label}` };
}
//# sourceMappingURL=session-cwd.js.map