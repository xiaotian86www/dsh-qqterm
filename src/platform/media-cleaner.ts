/** 富媒体过期清理：下载文件写入后不再变更，按文件 mtime 判断是否超过保留时长。 */
import { existsSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;


export async function cleanupExpiredMedia(mediaRoot: string, ttlHours: number, logger?: Logger): Promise<number> {
  if (ttlHours <= 0) return 0;
  if (!existsSync(mediaRoot)) return 0;

  const now = Date.now();
  const ttlMs = ttlHours * 60 * 60 * 1000;

  const entries = await readdir(mediaRoot, { withFileTypes: true });
  const files = entries.filter(entry => entry.isFile()).map(entry => entry.name);

  const results = await Promise.all(files.map(async (name) => {
    const filePath = join(mediaRoot, name);
    try {
      const info = await stat(filePath);
      if (now - info.mtimeMs <= ttlMs) return false;
      await rm(filePath, { force: true });
      logger?.debug(`qqterm: cleaned expired media: ${name}`);
      return true;
    } catch (err) {
      logger?.warn(`qqterm: media cleanup failed for ${name}: ${errorMessage(err)}`);
      return false;
    }
  }));

  return results.filter(Boolean).length;
}


export function startMediaCleanup(ctx: Context, mediaRoot: string, ttlHours: number, logger: Logger): void {
  if (ttlHours <= 0) return;

  logger.info(`qqterm: media cleanup started (ttl=${ttlHours}h, interval=1h, root=${mediaRoot})`);

  void cleanupExpiredMedia(mediaRoot, ttlHours, logger)
    .then((cleaned) => {
      if (cleaned > 0) logger.info(`qqterm: cleaned ${cleaned} expired media files`);
    })
    .catch((err) => {
      logger.warn(`qqterm: media cleanup failed: ${errorMessage(err)}`);
    });

  (ctx as unknown as { effect(fn: () => (() => Promise<void>) | void, name?: string): void })
    .effect(() => {
      const timer = setInterval(() => {
        void cleanupExpiredMedia(mediaRoot, ttlHours, logger)
          .then((n) => {
            if (n > 0) logger.info(`qqterm: cleaned ${n} expired media files`);
          })
          .catch((err) => {
            logger.warn(`qqterm: media cleanup failed: ${errorMessage(err)}`);
          });
      }, CLEANUP_INTERVAL_MS);

      return async () => { clearInterval(timer); };
    }, 'qqterm.media-cleanup');
}
