// 发送端口实现：出站唯一对外的门；发给谁在装配处绑定，调用点看不到。
// 正文与文件之外的载荷形状（卡片、ack、面板）各归各的生命周期，不再走这里。
import { basename } from 'node:path';
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger } from '../types.ts';
import type { PlatformPort } from './platform-port.ts';
import { createDelivery } from './delivery.ts';
import type { Outbox } from './outbox.ts';
import { errorMessage } from '../shared/utils.ts';
import type { DropReason, Send } from '../features/ports.ts';

export type { QQBotSender } from './platform-port.ts';
export type { DropReason, Send, SendText } from '../features/ports.ts';

export interface Outbound extends Send {
  /**
   * 正文 / 文件 / 图片的交接结果：门面（Send）按 void 暴露，实现把结局返回出来，
   * 让 Ask 与测试能等到「已发 / 已入队 / 判死」；功能层拿不到这个返回值。
   */
  text(sessionId: string | undefined, markdown: string, ttlMs?: number): Promise<DropReason | undefined>;
  file(sessionId: string | undefined, path: string): Promise<DropReason | undefined>;
  image(sessionId: string | undefined, mediaType: string, bytes: Uint8Array): Promise<DropReason | undefined>;
  /** 卡片：Ask 专用，形状不出现在 Send 契约里；整帧不切分。 */
  card(
    sessionId: string | undefined,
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
  /** 非当前会话的来源行与尾部动作：由功能层提供，投递层只调用，不判会话状态。 */
  decorate?: (sessionId: string, markdown: string, withFooter: boolean) => string;
  /** 本地文件的真实发送；missing 表示路径已经不可用 */
  sendFile: (path: string) => Promise<'sent' | 'missing'>;
  /** 图片的真实发送；mediaType 只作元数据，不参与 SDK 调用 */
  sendImage: (mediaType: string, bytes: Uint8Array) => Promise<void>;
}

export function createOutbound(options: CreateOutboundOptions): Outbound {
  const { chat, logger, outbox, decorate, sendFile, sendImage } = options;
  const delivery = createDelivery({
    chat,
    outbox,
    ...(logger === undefined ? {} : { logger }),
  });

  const deliverText = (
    sessionId: string | undefined,
    markdown: string,
    keyboard: InlineKeyboard | undefined,
    ttlMs: number | undefined,
  ): Promise<DropReason | undefined> => {
    // 卡片不带署名尾部：尾部动作会混进键盘上方的正文
    const shown = sessionId !== undefined && decorate !== undefined
      ? decorate(sessionId, markdown, keyboard === undefined)
      : markdown;
    return delivery.text({
      markdown: shown,
      ...(keyboard === undefined ? {} : { keyboard }),
      ...(ttlMs === undefined || ttlMs < 0 ? {} : { ttlMs }),
      ...(sessionId === undefined ? {} : { sessionId }),
    });
  };

  // 正文、文件、图片只走到「交给投递层」为止；终态与告知都在投递层，
  // 这里只兜住意外抛错，免得变成宿主侧的致命未捕获 rejection。
  const fire = (work: Promise<DropReason | undefined>): Promise<DropReason | undefined> =>
    work.catch((err: unknown) => {
      logger?.error(`qqterm: send failed: ${errorMessage(err)}`);
      return 'transient';
    });

  return {
    text: (sessionId, markdown, ttlMs) => fire(deliverText(sessionId, markdown, undefined, ttlMs)),
    card: (sessionId, markdown, keyboard, ttlMs) => deliverText(sessionId, markdown, keyboard, ttlMs),
    file: (sessionId, path) => fire(delivery.file({
      name: basename(path),
      run: () => sendFile(path),
      ...(sessionId === undefined ? {} : { sessionId }),
    })),
    image: (sessionId, mediaType, bytes) => fire(delivery.file({
      name: '图片',
      run: () => sendImage(mediaType, bytes),
      ...(sessionId === undefined ? {} : { sessionId }),
    })),
    flush: async () => {
      await outbox.flush();
    },
    drop: () => {
      outbox.clear();
    },
  };
}
