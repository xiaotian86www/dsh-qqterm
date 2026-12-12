/**
 * 共享的媒体文件发送 — 按扩展名分发到 SDK 的四类发送器
 *
 * 单一事实源：交付物投递（present 声明的文件）与 `/get` 共用同一套
 * 扩展名分类与发送失败判定，行为不会漂移。
 *
 * 不限制目录：插件只服务唯一绑定用户（`access.owner`），文件永远只发到
 * 该用户的私聊，路径白名单没有额外的安全收益。
 *
 * 上层用绑定过 peer 的 MediaSender：投递目标在装配处绑定一次，调用点只说
 * 发哪个文件，不构造、不传递平台目标。
 */
import { stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { ReplyTarget } from '../types.ts';
import { resolveAgentCwd } from '../shared/dirs.ts';
import { errorMessage } from '../shared/utils.ts';

export { resolveAgentCwd };

/** 发送器最小接口（QQBot 实例满足） */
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

/** sendMediaFile 的结果：成功附带元数据；缺失不抛错；失败携带原因供日志与错误信息透出 */
export type SendMediaResult =
  | { outcome: 'sent'; size: number; fileUuid?: string; messageId?: string }
  | { outcome: 'missing' }
  | { outcome: 'failed'; error: string };

/**
 * 按扩展名分类发送一个本地文件
 *
 * 文件不存在、不是普通文件时返回 missing（不抛错，调用方决定降级文案）；
 * 平台发送失败返回 failed。文件名透传给通用文件通道。
 */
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

  try {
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
  } catch (err) {
    return { outcome: 'failed', error: errorMessage(err) };
  }
}

/** 绑定聊天对象的媒体发送器：上层只说发哪个文件 */
export interface MediaSender {
  send(filePath: string, opts?: { fileName?: string }): Promise<SendMediaResult>;
}

/** 把唯一绑定用户绑进发送器；目标只在媒体层内部出现 */
export function createMediaSender(bot: MediaSenderLike, peer: string): MediaSender {
  const target: ReplyTarget = { scope: 'c2c', targetId: peer };
  return {
    send: (filePath, opts) => sendMediaFile(bot, target, filePath, opts),
  };
}
