import { basename } from 'node:path';
import type { Logger } from '../types.ts';
import type { Keyboard } from './content.ts';
import type { PlatformPort } from './platform-port.ts';
import { createDelivery } from './delivery.ts';
import type { Outbox } from './outbox.ts';
import { errorMessage } from '../errors.ts';
import { createAsk } from './ask.ts';
import type { DropReason, OutboundPort } from '../features/index.ts';

export type { DropReason } from '../features/index.ts';

/** 投递层的控制面：只由装配根持有，功能层看不到。 */
export interface OutboundControl {
  /** 公共端口只暴露 void；这里的结局仅供装配处与测试等待。 */
  text(markdown: string, ttlMs?: number): Promise<DropReason | undefined>;
  file(path: string): Promise<DropReason | undefined>;
  image(bytes: Uint8Array): Promise<DropReason | undefined>;
  handleButton(raw: string, clicker: string | undefined): boolean;
  card(
    markdown: string,
    keyboard: Keyboard | undefined,
    ttlMs?: number,
    onDiscard?: (reason: DropReason) => void,
  ): Promise<DropReason | undefined>;
  /** 生命周期由装配处持有，功能层不调：补发积压。 */
  flush(): Promise<void>;
  /** 生命周期由装配处持有，功能层不调：通道永久失效时丢弃积压。 */
  drop(): void;
  /** 生命周期由装配处持有，功能层不调：卸载时结束本层全部未决提问。 */
  dispose(): void;
}

export interface Outbound {
  readonly port: OutboundPort;
  readonly control: OutboundControl;
  /** 注入跨层依赖；只允许调用一次。 */
  wire(deps: OutboundDeps): void;
}

/** 投递层的跨层依赖；构造时只带日志。 */
export interface OutboundDeps {
  chat: PlatformPort;
  outbox: Outbox;
  /** 本地文件的真实发送；missing 表示路径已经不可用 */
  sendFile: (path: string) => Promise<'sent' | 'missing'>;
  sendImage: (bytes: Uint8Array) => Promise<void>;
  /** 点击者身份校验；缺省只在单测里按非绑定用户处理 */
  isOwner?: (clicker: string | undefined) => boolean;
}

export function createOutbound(logger?: Logger): Outbound {
  let built: { port: OutboundPort; control: OutboundControl } | undefined;
  const requireBuilt = () => {
    if (built === undefined) throw new Error('投递层尚未 wire');
    return built;
  };
  return {
    get port() { return requireBuilt().port; },
    get control() { return requireBuilt().control; },

    wire(deps) {
      if (built !== undefined) throw new Error('投递层已 wire');
      const { chat, outbox, sendFile, sendImage, isOwner } = deps;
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

      // 终态与告知都在投递层，这里只兜意外抛错，免得成为宿主侧致命未捕获 rejection。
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

      const control: OutboundControl = {
        text: (markdown, ttlMs) => fire(deliverText(markdown, undefined, ttlMs)),
        card: (markdown, keyboard, ttlMs, onDiscard) => deliverText(markdown, keyboard, ttlMs, onDiscard),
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

      built = {
        control,
        port: {
          text: (markdown, ttlMs) => {
            void control.text(markdown, ttlMs);
          },
          file: (path) => {
            void control.file(path);
          },
          image: (bytes) => {
            void control.image(bytes);
          },
          ask: (request) => askDelivery.ask(request),
        },
      };
    },
  };
}
