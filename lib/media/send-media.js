/** 媒体发送单一事实源：present 投递与 /get 共用扩展名分类与失败判定；目录不设限。 */
import { stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { resolveAgentCwd } from "../features/shared/dirs.js";
export { resolveAgentCwd };
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm']);
const VOICE_EXTS = new Set(['.mp3', '.wav', '.ogg', '.aac', '.silk', '.amr']);
async function sendMediaFile(bot, target, filePath, opts = {}) {
    let size;
    try {
        const info = await stat(filePath);
        if (!info.isFile())
            return { outcome: 'missing' };
        size = info.size;
    }
    catch {
        return { outcome: 'missing' };
    }
    const fileName = opts.fileName ?? basename(filePath);
    const ext = extname(filePath).toLowerCase();
    const source = { localPath: filePath };
    const result = ext === '.gif' || IMAGE_EXTS.has(ext)
        ? await bot.sendImage(target, source)
        : VIDEO_EXTS.has(ext)
            ? await bot.sendVideo(target, source)
            : VOICE_EXTS.has(ext)
                ? await bot.sendVoice(target, source)
                : await bot.sendFile(target, source, { fileName });
    return {
        outcome: 'sent',
        size,
        ...(result.upload.file_uuid !== undefined ? { fileUuid: result.upload.file_uuid } : {}),
        ...(result.message?.id !== undefined ? { messageId: result.message.id } : {}),
    };
}
export function createMediaSender(bot, peer) {
    const target = { scope: 'c2c', targetId: peer };
    return {
        send: (filePath, opts) => sendMediaFile(bot, target, filePath, opts),
    };
}
//# sourceMappingURL=send-media.js.map