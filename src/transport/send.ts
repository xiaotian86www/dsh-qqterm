// 发送端口实现：出站唯一对外的门；发给谁在装配处绑定，调用点看不到。
// 正文与文件之外的载荷形状（卡片、ack、面板）各归各的生命周期，不再走这里。
import { basename } from 'node:path';
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger } from '../types.ts';
import type { PlatformPort } from './platform-port.ts';
import { createDelivery } from './delivery.ts';
import type { Outbox } from './outbox.ts';
import { errorMessage } from '../features/shared/utils.ts';
import type { DropReason, Send } from '../features/ports.ts';

export type { QQBotSender } from './platform-port.ts';
export type { DropReason, Send, SendText } from '../features/ports.ts';

export interface Outbound extends Send {
  /**
   * 正文 / 文件 / 图片的交接结果：门面（Send）按 void 暴露，实现把结局返回出来，
   * 让 Ask 与测试能等到「已发 / 已入队 / 判死」；功能层拿不到这个返回值。
   */
  text(markdown: string, ttlMs?: number): Promise<DropReason | undefined>;
  file(path: string): Promise<DropReason | undefined>;
  image(mediaType: string, bytes: Uint8Array): Promise<DropReason | undefined>;
  /** 卡片：Ask 专用，形状不出现在 Send 契约里；整帧不切分。 */
  card(
    markdown: string,
    keyboard: InlineKeyboard | undefined,
    ttlMs?: number,
  ): Promise<DropReason | undefined>;
  /** 通道恢复后补发积压；生命周期由装配处持有，功能层不调。 */
  flush(): Promise<void>;
  /** 通道永久失效时丢弃积压；生命周期由装配处持有，功能层不调。 */
  drop(): void;
}

export interface CreateOutboundOptions {
  chat: PlatformPort;
  logger?: Logger;
  outbox: Outbox;
  /** 本地文件的真实发送；missing 表示路径已经不可用 */
  sendFile: (path: string) => Promise<'sent' | 'missing'>;
  /** 图片的真实发送；mediaType 只作元数据，不参与 SDK 调用 */
  sendImage: (mediaType: string, bytes: Uint8Array) => Promise<void>;
}

export function createOutbound(options: CreateOutboundOptions): Outbound {
  const { chat, logger, outbox, sendFile, sendImage } = options;
  const delivery = createDelivery({
    chat,
    outbox,
    ...(logger === undefined ? {} : { logger }),
  });

  const deliverText = (
    markdown: string,
    keyboard: InlineKeyboard | undefined,
    ttlMs: number | undefined,
  ): Promise<DropReason | undefined> => delivery.text({
    markdown,
    ...(keyboard === undefined ? {} : { keyboard }),
    ...(ttlMs === undefined || ttlMs < 0 ? {} : { ttlMs }),
  });

  // 正文、文件、图片只走到「交给投递层」为止；终态与告知都在投递层，
  // 这里只兜住意外抛错，免得变成宿主侧的致命未捕获 rejection。
  const fire = (work: Promise<DropReason | undefined>): Promise<DropReason | undefined> =>
    work.catch((err: unknown) => {
      logger?.error(`qqterm: send failed: ${errorMessage(err)}`);
      return 'transient';
    });

  return {
    text: (markdown, ttlMs) => fire(deliverText(markdown, undefined, ttlMs)),
    card: (markdown, keyboard, ttlMs) => deliverText(markdown, keyboard, ttlMs),
    file: (path) => fire(delivery.file({
      name: basename(path),
      run: () => sendFile(path),
    })),
    image: (mediaType, bytes) => fire(delivery.file({
      name: '图片',
      run: () => sendImage(mediaType, bytes),
    })),
    flush: async () => {
      await outbox.flush();
    },
    drop: () => {
      outbox.clear();
    },
  };
}
