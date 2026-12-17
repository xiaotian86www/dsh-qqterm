/** 富媒体过期清理：下载文件写入后不再变更，按文件 mtime 判断是否超过保留时长。 */
import { existsSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from "../errors.js";
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
export async function cleanupExpiredMedia(mediaRoot, ttlHours, logger) {
    if (ttlHours <= 0)
        return 0;
    if (!existsSync(mediaRoot))
        return 0;
    const now = Date.now();
    const ttlMs = ttlHours * 60 * 60 * 1000;
    const entries = await readdir(mediaRoot, { withFileTypes: true });
    const files = entries.filter(entry => entry.isFile()).map(entry => entry.name);
    const results = await Promise.all(files.map(async (name) => {
        const filePath = join(mediaRoot, name);
        try {
            const info = await stat(filePath);
            if (now - info.mtimeMs <= ttlMs)
                return false;
            await rm(filePath, { force: true });
            logger?.debug(`qqterm: cleaned expired media: ${name}`);
            return true;
        }
        catch (err) {
            logger?.warn(`qqterm: media cleanup failed for ${name}: ${errorMessage(err)}`);
            return false;
        }
    }));
    return results.filter(Boolean).length;
}
/** 启动周期清理并返回停止函数；定时器由平台根的 dispose 收掉。 */
export function startMediaCleanup(mediaRoot, ttlHours, logger) {
    if (ttlHours <= 0)
        return () => { };
    logger.info(`qqterm: media cleanup started (ttl=${ttlHours}h, interval=1h, root=${mediaRoot})`);
    const sweep = () => {
        void cleanupExpiredMedia(mediaRoot, ttlHours, logger)
            .then((cleaned) => {
            if (cleaned > 0)
                logger.info(`qqterm: cleaned ${cleaned} expired media files`);
        })
            .catch((err) => {
            logger.warn(`qqterm: media cleanup failed: ${errorMessage(err)}`);
        });
    };
    sweep();
    const timer = setInterval(sweep, CLEANUP_INTERVAL_MS);
    return () => { clearInterval(timer); };
}
//# sourceMappingURL=media-cleaner.js.map