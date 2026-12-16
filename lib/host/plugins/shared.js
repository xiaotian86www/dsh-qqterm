/**
 * 插件安装 / 更新 / 启停与热重载共用的落盘状态工具。
 *
 * 两边都可能把 qqterm 自己换掉：结论先落盘，由新 fiber 的 announce 补发；
 * 通知交给投递层即算接手，未接手的通知留给下一次补发。
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { createSettledWatch } from "../../features/shared/state-watch.js";
import { errorText } from "../../features/shared/utils.js";
/** 结果轮询间隔（reconcile 通常在一秒内落盘） */
const NOTICE_POLL_MS = 2_000;
/** 超过这个时长的记录不再当作「进行中」，也不再补发陈旧通知 */
export const NOTICE_STALE_MS = 600_000;
/** 按 profile 目录隔离的状态文件路径：profileDir 的短摘要作文件名 */
export function profileScopedPath(dir, stem, profileDir) {
    const digest = createHash('sha1').update(profileDir ?? '').digest('hex').slice(0, 8);
    return resolve(dir, stem === '' ? `${digest}.json` : `${stem}-${digest}.json`);
}
export function createDeferredNotice(options) {
    const { read, write, expire, render, notify, warnLabel, logger } = options;
    let delivering = false;
    const clearNotice = (state) => {
        // 只清这一轮的 notify：发送期间可能已有新一轮写下了自己的通知
        const latest = read();
        if (latest !== undefined && latest.startedAt === state.startedAt) {
            write({ ...latest, notify: undefined });
        }
    };
    const deliver = async (state) => {
        if (delivering)
            return;
        if (state.notify === undefined)
            return;
        const text = render(state);
        if (text === undefined)
            return;
        delivering = true;
        try {
            // notify 只把文案交给投递层：返回即已接手，排队、分片与失败告知都由投递层负责
            notify(text);
            clearNotice(state);
        }
        catch (err) {
            logger.warn(`${warnLabel}: ${errorText(err)}`);
        }
        finally {
            delivering = false;
        }
    };
    /** 结论晚于 ready 落盘：后台等它，最长等到陈旧线 */
    const watch = createSettledWatch({
        pollMs: NOTICE_POLL_MS,
        staleMs: NOTICE_STALE_MS,
        read,
        write,
        expire,
        logger,
    });
    const announce = async () => {
        const state = read();
        if (state === undefined || state.notify === undefined)
            return;
        // 陈旧记录不再补发，免得正常重启后冒出上一轮的通知
        if (Date.now() - state.startedAt > NOTICE_STALE_MS) {
            clearNotice(state);
            return;
        }
        // 结论还没落盘：交给后台轮询，别在 ready / 命令路径上等
        if (state.phase === undefined) {
            watch(state.startedAt, deliver);
            return;
        }
        await deliver(state);
    };
    return { deliver, announce };
}
//# sourceMappingURL=shared.js.map