import { basename } from 'node:path';
import type { Logger } from '../types.ts';
import type { Keyboard } from './content.ts';
import type { ChannelFault, PlatformPort } from './platform-port.ts';
import { createDelivery } from './delivery.ts';
import { Outbox } from './outbox.ts';
import { errorMessage } from '../errors.ts';
import { createAsk } from './ask.ts';
import type { DropReason, OutboundPort } from '../features/index.ts';

export type { DropReason } from '../features/index.ts';

/** 投递层的明细面：发送结局供投递层自身与测试使用，功能层看不到。 */
export interface OutboundControl {
  /** 公共端口只暴露 void；这里的结局仅供投递层自身与测试等待。 */
  text(markdown: string, ttlMs?: number): Promise<DropReason | undefined>;
  file(path: string): Promise<DropReason | undefined>;
  image(bytes: Uint8Array): Promise<DropReason | undefined>;
  card(
    markdown: string,
    keyboard: Keyboard | undefined,
    ttlMs?: number,
    onDiscard?: (reason: DropReason) => void,
  ): Promise<DropReason | undefined>;
}

export interface Outbound {
  /** 注入跨层依赖；只允许调用一次，返回供装配接线的端口。 */
  wire(deps: OutboundDeps): OutboundPorts;
  /** 等已提交的发送收尾，最多 3 秒；随后结束待答并丢弃积压。 */
  stop(): Promise<void>;
}

/** 投递层供装配注入其他层的端口；按钮配对留在投递层内部。 */
export interface OutboundPorts {
  readonly port: OutboundPort;
  button(raw: string, clicker: string | undefined): boolean;
}

/** 发送结局仅供投递层自身与单测等待；装配与功能层只拿 Outbound / OutboundPort。 */
export interface OutboundDetail extends Outbound {
  readonly control: OutboundControl;
  readonly port: OutboundPort;
}

/** 单测可注入队列以观察积压；生产由投递层自己持有队列。 */
export interface OutboundOptions {
  outbox?: Outbox;
}

const STOP_WAIT_MS = 3000;

/** 投递层的跨层依赖；构造时只带日志。 */
export interface OutboundDeps {
  chat: PlatformPort;
  classify: (err: unknown) => ChannelFault;
  /** 本地文件的真实发送；missing 表示路径已经不可用 */
  sendFile: (path: string) => Promise<'sent' | 'missing'>;
  sendImage: (bytes: Uint8Array) => Promise<void>;
  /** 点击者身份校验；缺省只在单测里按非绑定用户处理 */
  isOwner?: (clicker: string | undefined) => boolean;
  /** 通道永久失效时通知；装配处据此走正常停止流程。 */
  onChannelBroken?: (reason: string) => void;
}

const NOOP_LOGGER: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

export function createOutbound(logger?: Logger, options: OutboundOptions = {}): OutboundDetail {
  const outbox = options.outbox ?? new Outbox({ logger: logger ?? NOOP_LOGGER });
  let built: {
    port: OutboundPort;
    control: OutboundControl;
    handleButton: (raw: string, clicker: string | undefined) => boolean;
    stop: () => Promise<void>;
  } | undefined;
  const requireBuilt = () => {
    if (built === undefined) throw new Error('投递层尚未 wire');
    return built;
  };
  return {
    get port() { return requireBuilt().port; },
    get control() { return requireBuilt().control; },

    wire(deps) {
      if (built !== undefined) throw new Error('投递层已 wire');
      const { chat, classify, sendFile, sendImage, isOwner, onChannelBroken } = deps;
      outbox.wire({ classify });
      if (onChannelBroken !== undefined) outbox.onChannelBroken(onChannelBroken);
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

      const askDelivery = createAsk({
        sendCard: (markdown, keyboard, ttlMs, onDiscard) =>
          deliverText(markdown, keyboard as Keyboard | undefined, ttlMs, onDiscard),
        sendText: (markdown) => {
          void fire(deliverText(markdown, undefined, undefined));
        },
        logger: logger ?? NOOP_LOGGER,
        isOwner: isOwner ?? (() => false),
      });

      const control: OutboundControl = {
        text: (markdown, ttlMs) => fire(deliverText(markdown, undefined, ttlMs)),
        card: (markdown, keyboard, ttlMs, onDiscard) => deliverText(markdown, keyboard, ttlMs, onDiscard),
        file: (path) => fire(delivery.file({
          name: basename(path),
          run: () => sendFile(path),
        })),
        image: (bytes) => fire(delivery.file({
          name: '图片',
          run: () => sendImage(bytes),
        })),
      };

      built = {
        control,
        handleButton: (raw, clicker) => askDelivery.handleButton(raw, clicker),
        stop: async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              outbox.settle(),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, STOP_WAIT_MS);
                timer.unref?.();
              }),
            ]);
          } catch (err) {
            logger?.warn(`退出通知发送失败: ${errorMessage(err)}`);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
          askDelivery.dispose();
          outbox.clear();
        },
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
      return { port: built.port, button: built.handleButton };
    },

    stop() { return requireBuilt().stop(); },
  };
}
