// 发送端口实现：出站唯一对外的门；发给谁在装配处绑定，调用点看不到。
// 正文与文件之外的载荷形状（卡片、ack、面板）各归各的生命周期，不再走这里。
import { basename } from 'node:path';
import type { Logger } from '../types.ts';
import type { Keyboard } from './content.ts';
import type { PlatformPort } from './platform-port.ts';
import { createDelivery } from './delivery.ts';
import type { Outbox } from './outbox.ts';
import { errorMessage } from '../features/shared/utils.ts';
import { createAsk } from './ask.ts';
import type { DropReason, OutboundPort } from '../features/ports.ts';

export type { DropReason } from '../features/ports.ts';

export interface Outbound {
  /**
   * 正文 / 文件 / 图片的交接结果：公共出站端口按 void 暴露，实现把结局返回出来，
   * 让提问卡片与测试能等到「已发 / 已入队 / 判死」；功能层拿不到这个返回值。
   */
  text(markdown: string, ttlMs?: number): Promise<DropReason | undefined>;
  file(path: string): Promise<DropReason | undefined>;
  image(bytes: Uint8Array): Promise<DropReason | undefined>;
  /** 提问：投递层实现 OutboundPort.ask，卡片发送与终态都在这里。 */
  ask: OutboundPort['ask'];
  /** 按钮点击配对：身份已由平台层校验，这里再复核一次。 */
  handleButton(raw: string, clicker: string | undefined): boolean;
  /** 卡片：投递层内部使用，形状不出现在 OutboundPort 契约里；整帧不切分。 */
  card(
    markdown: string,
    keyboard: Keyboard | undefined,
    ttlMs?: number,
    onDiscard?: (reason: DropReason) => void,
  ): Promise<DropReason | undefined>;
  /** 通道恢复后补发积压；生命周期由装配处持有，功能层不调。 */
  flush(): Promise<void>;
  /** 通道永久失效时丢弃积压；生命周期由装配处持有，功能层不调。 */
  drop(): void;
  /** 卸载收尾：结束本层持有的全部未决提问；生命周期由装配处持有，功能层不调。 */
  dispose(): void;
}

export interface CreateOutboundOptions {
  chat: PlatformPort;
  logger?: Logger;
  outbox: Outbox;
  /** 本地文件的真实发送；missing 表示路径已经不可用 */
  sendFile: (path: string) => Promise<'sent' | 'missing'>;
  /** 图片的真实发送 */
  sendImage: (bytes: Uint8Array) => Promise<void>;
  /** 点击者身份校验；缺省只在单测里按非绑定用户处理 */
  isOwner?: (clicker: string | undefined) => boolean;
}

export function createOutbound(options: CreateOutboundOptions): Outbound {
  const { chat, logger, outbox, sendFile, sendImage, isOwner } = options;
  const delivery = createDelivery({
    chat,
    outbox,
    ...(logger === undefined ? {} : { logger }),
  });

  const deliverText = (
    markdown: string,
    keyboard: Keyboard | undefined,
    ttlMs: number | undefined,
    onDiscard?: (reason: DropReason) => void,
  ): Promise<DropReason | undefined> => delivery.text({
    markdown,
    ...(keyboard === undefined ? {} : { keyboard }),
    ...(ttlMs === undefined || ttlMs < 0 ? {} : { ttlMs }),
    ...(onDiscard === undefined ? {} : { onDiscard }),
  });

  // 正文、文件、图片只走到「交给投递层」为止；终态与告知都在投递层，
  // 这里只兜住意外抛错，免得变成宿主侧的致命未捕获 rejection。
  const fire = (work: Promise<DropReason | undefined>): Promise<DropReason | undefined> =>
    work.catch((err: unknown) => {
      logger?.error(`qqterm: send failed: ${errorMessage(err)}`);
      return 'transient';
    });

  const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const askDelivery = createAsk({
    sendCard: (markdown, keyboard, ttlMs, onDiscard) =>
      deliverText(markdown, keyboard as Keyboard | undefined, ttlMs, onDiscard),
    sendText: (markdown) => {
      void fire(deliverText(markdown, undefined, undefined));
    },
    logger: logger ?? noopLogger,
    isOwner: isOwner ?? (() => false),
  });

  return {
    text: (markdown, ttlMs) => fire(deliverText(markdown, undefined, ttlMs)),
    card: (markdown, keyboard, ttlMs, onDiscard) => deliverText(markdown, keyboard, ttlMs, onDiscard),
    ask: (request) => askDelivery.ask(request),
    handleButton: (raw, clicker) => askDelivery.handleButton(raw, clicker),
    file: (path) => fire(delivery.file({
      name: basename(path),
      run: () => sendFile(path),
    })),
    image: (bytes) => fire(delivery.file({
      name: '图片',
      run: () => sendImage(bytes),
    })),
    flush: async () => {
      await outbox.flush();
    },
    drop: () => {
      outbox.clear();
    },
    dispose: () => {
      askDelivery.dispose();
    },
  };
}
