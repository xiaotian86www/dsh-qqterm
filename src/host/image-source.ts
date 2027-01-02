/** 宿主附件图片 → 功能层图片内容；功能层与投递层都不再接触宿主附件服务。 */
import { readFile } from 'node:fs/promises';
import type { MessageContentBlock } from '../features/index.ts';
import type { RawSessionEvent } from './session-events.ts';
import { errorMessage } from '../errors.ts';

export interface AttachmentRef {
  attachmentId: string;
  mediaType: string;
}

export interface AttachmentReaderLike {
  imageHostPath?(ref: AttachmentRef): string | undefined;
  readImage?(ref: AttachmentRef, signal?: AbortSignal): Promise<{ data: Uint8Array }>;
}

/** 在事件进入功能层前把 image 块读成字节；读不到的块保持原样，由出站路由跳过。 */
export type EventPreparer = (event: RawSessionEvent) => Promise<RawSessionEvent>;

export interface ImagePreparerLogger {
  debug?(msg: string): void;
}

export function createEventImagePreparer(
  attachments: AttachmentReaderLike | undefined,
  logger: ImagePreparerLogger = {},
): EventPreparer {
  return async (event) => {
    if (event.type !== 'assistant/message') return event;
    const message = (event.data as { message?: { content?: unknown } }).message;
    if (message === undefined || !Array.isArray(message.content)) return event;

    const seen = new Set<string>();
    const content = await Promise.all(message.content.map(async (rawBlock) => {
      if (rawBlock === null || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) return rawBlock;
      const block = rawBlock as MessageContentBlock;
      if (block.type !== 'image' || block.offloaded === true || block.image !== undefined) return rawBlock;

      const attachment = block.attachment as AttachmentRef | undefined;
      if (
        attachment === undefined
        || typeof attachment.attachmentId !== 'string'
        || attachment.attachmentId === ''
        || typeof attachment.mediaType !== 'string'
        || attachment.mediaType === ''
      ) {
        return rawBlock;
      }
      if (seen.has(attachment.attachmentId)) return rawBlock;
      seen.add(attachment.attachmentId);

      try {
        const image = await imageOf(attachment, attachments);
        return image === undefined ? rawBlock : { ...block, image };
      } catch (err) {
        logger.debug?.(`qqterm: 图片附件读取失败 attachmentId=${attachment.attachmentId}: ${errorMessage(err)}`);
        return rawBlock;
      }
    }));

    return { ...event, data: { ...event.data, message: { ...message, content } } };
  };
}

async function imageOf(
  ref: AttachmentRef,
  attachments: AttachmentReaderLike | undefined,
): Promise<{ mediaType: string; bytes: Uint8Array } | undefined> {
  if (attachments === undefined) return undefined;

  if (attachments.imageHostPath !== undefined) {
    const path = attachments.imageHostPath(ref);
    if (path !== undefined && path !== '') {
      try {
        return { mediaType: ref.mediaType, bytes: await readFile(path) };
      } catch {
        // 路径失效时继续走字节读取
      }
    }
  }

  if (attachments.readImage === undefined) return undefined;
  const stored = await attachments.readImage(ref);
  if (stored.data.length === 0) return undefined;
  return { mediaType: ref.mediaType, bytes: stored.data };
}

/** 装配处只把宿主上下文交给这一入口；附件服务的形状不离开适配层。 */
export function createHostEventPreparer(ctx: unknown, logger: ImagePreparerLogger = {}): EventPreparer {
  const attachments = (ctx as { attachments?: AttachmentReaderLike }).attachments;
  return createEventImagePreparer(attachments, logger);
}
