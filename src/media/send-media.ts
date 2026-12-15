/** 媒体发送单一事实源：present 投递与 /get 共用扩展名分类与失败判定；目录不设限。 */
import { stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { ReplyTarget } from '../types.ts';
import { resolveAgentCwd } from '../features/shared/dirs.ts';

export { resolveAgentCwd };

export interface MediaSendResult {
  upload: { file_uuid: string };
  message?: { id?: string };
}

export interface MediaSenderLike {
  sendImage(target: ReplyTarget, source: { localPath?: string }): Promise<MediaSendResult>;
  sendVideo(target: ReplyTarget, source: { localPath?: string }): Promise<MediaSendResult>;
  sendVoice(target: ReplyTarget, source: { localPath?: string }): Promise<MediaSendResult>;
  sendFile(target: ReplyTarget, source: { localPath?: string }, opts?: { fileName?: string }): Promise<MediaSendResult>;
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm']);
const VOICE_EXTS = new Set(['.mp3', '.wav', '.ogg', '.aac', '.silk', '.amr']);

export type SendMediaResult =
  | { outcome: 'sent'; size: number; fileUuid?: string; messageId?: string }
  | { outcome: 'missing' };


async function sendMediaFile(
  bot: MediaSenderLike,
  target: ReplyTarget,
  filePath: string,
  opts: { fileName?: string } = {},
): Promise<SendMediaResult> {
  let size: number;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return { outcome: 'missing' };
    size = info.size;
  } catch {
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

export interface MediaSender {
  send(filePath: string, opts?: { fileName?: string }): Promise<SendMediaResult>;
}

export function createMediaSender(bot: MediaSenderLike, peer: string): MediaSender {
  const target: ReplyTarget = { scope: 'c2c', targetId: peer };
  return {
    send: (filePath, opts) => sendMediaFile(bot, target, filePath, opts),
  };
}
