// Outbox：同一聊天只有一条发送 FIFO；顺序、有效期与补发都归队列。
// 补发遇到仍 transient 就停在这条上；内容类或过期单条丢弃、不挡后面的。队列在内存里，不落盘。
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import type { ChannelFault } from './platform-port.ts';
import type { DropReason } from '../features/ports.ts';

export type { ChannelFault } from './platform-port.ts';

const MAX_PENDING = 200;

export type DeliveryOutcome =
  | 'sent'
  | 'queued'
  | 'expired'
  | 'oversize'
  | 'blocked'
  | 'unavailable';

export type DiscardReason = DropReason;

export type DiscardNotice = (reason: DiscardReason) => Promise<void> | void;

export interface DeliverOptions {
  ttlMs?: number;
  onDiscard?: DiscardNotice;
}

interface QueuedSend {
  label: string;
  run: () => Promise<unknown>;
  expiresAt?: number;
  onDiscard?: DiscardNotice;
}

export interface OutboxOptions {
  logger: Logger;
}

/** 平台故障分类；装配处注入，队列本身不摸平台错误形状。 */
export interface OutboxDeps {
  classify: (err: unknown) => ChannelFault;
}

function errorText(err: unknown): string {
  return errorMessage(err);
}

function isExpired(item: QueuedSend, now: number): boolean {
  return item.expiresAt !== undefined && now >= item.expiresAt;
}

export class Outbox {
  private queue: QueuedSend[] = [];
  private chain: Promise<void> = Promise.resolve();
  private readonly logger: Logger;
  private classify: ((err: unknown) => ChannelFault) | undefined;
  private readonly brokenHandlers: Array<(reason: string) => void> = [];
  private flushing = false;

  public constructor(options: OutboxOptions) {
    this.logger = options.logger;
  }

  /** 注入平台故障分类；只允许调用一次。 */
  public wire(deps: OutboxDeps): void {
    if (this.classify !== undefined) throw new Error('投递队列已 wire');
    this.classify = deps.classify;
  }

  private fault(err: unknown): ChannelFault {
    if (this.classify === undefined) throw new Error('投递队列尚未 wire');
    return this.classify(err);
  }

  public deliver(
    label: string,
    run: () => Promise<unknown>,
    options: DeliverOptions = {},
  ): Promise<DeliveryOutcome> {
    const expiresAt = options.ttlMs === undefined ? undefined : Date.now() + options.ttlMs;
    const item: QueuedSend = {
      label,
      run,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(options.onDiscard === undefined ? {} : { onDiscard: options.onDiscard }),
    };
    return this.onChain(() => this.attempt(item));
  }

  public async flush(): Promise<void> {
    if (this.flushing || this.queue.length === 0) return;
    this.flushing = true;
    try {
      await this.onChain(() => this.drain());
    } finally {
      this.flushing = false;
    }
  }

  /** 渠道永久不可用时通知；装配根在这里收回投递层与功能层的挂起状态。 */
  public onChannelBroken(handler: (reason: string) => void): () => void {
    this.brokenHandlers.push(handler);
    return () => {
      const index = this.brokenHandlers.indexOf(handler);
      if (index >= 0) this.brokenHandlers.splice(index, 1);
    };
  }

  public clear(): void {
    if (this.queue.length > 0) this.logger.warn(`qqterm: dropping ${this.pendingCount()} queued message(s)`);
    this.queue = [];
  }

  public pendingCount(): number {
    return this.queue.length;
  }

  private onChain<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.chain;
    const result = previous.then(() => task());
    this.chain = result.then(() => {}, () => {});
    return result;
  }

  private async attempt(item: QueuedSend): Promise<DeliveryOutcome> {
    if (isExpired(item, Date.now())) {
      this.logDiscard(item, 'expired');
      await item.onDiscard?.('expired');
      return 'expired';
    }
    if (this.queue.length > 0) {
      await this.enqueue(item);
      return 'queued';
    }

    try {
      await item.run();
      return 'sent';
    } catch (err) {
      let failure = this.fault(err);
      if (failure === 'transient') {
        // 首次失败只给一次即时重试；之后仍失败就入队等恢复信号，补发阶段不再重试。
        this.logger.warn(`qqterm: ${item.label} failed, retrying once: ${errorText(err)}`);
        try {
          await item.run();
          return 'sent';
        } catch (retryErr) {
          err = retryErr;
          failure = this.fault(retryErr);
        }
      }
      if (failure === 'unavailable') return this.breakChannel(err);
      if (failure !== 'transient') {
        this.logger.warn(`qqterm: ${item.label} not delivered (${failure}): ${errorText(err)}`);
        return failure;
      }
      this.logger.error(`qqterm: ${item.label} failed, queued until the channel recovers: ${errorText(err)}`);
      await this.enqueue(item);
      return 'queued';
    }
  }

  private async enqueue(item: QueuedSend): Promise<void> {
    await this.purgeExpired();
    if (this.queue.length >= MAX_PENDING) {
      const dropped = this.queue.shift();
      if (dropped !== undefined) {
        this.logDiscard(dropped, 'overflow');
        await dropped.onDiscard?.('overflow');
      }
    }
    this.queue.push(item);
  }

  private async purgeExpired(): Promise<void> {
    const now = Date.now();
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const item = this.queue[i]!;
      if (!isExpired(item, now)) continue;
      this.queue.splice(i, 1);
      this.logDiscard(item, 'expired');
      await item.onDiscard?.('expired');
    }
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const item = this.queue[0]!;
      if (isExpired(item, Date.now())) {
        this.queue.shift();
        this.logDiscard(item, 'expired');
        await item.onDiscard?.('expired');
        continue;
      }
      try {
        await item.run();
        this.queue.shift();
      } catch (err) {
        const failure = this.fault(err);
        if (failure === 'unavailable') {
          this.breakChannel(err);
          return;
        }
        if (failure === 'oversize' || failure === 'blocked') {
          this.queue.shift();
          this.logger.error(`qqterm: ${item.label} dropped after recovery (${failure}): ${errorText(err)}`);
          await item.onDiscard?.(failure);
          continue;
        }
        this.logger.warn(
          `qqterm: ${item.label} still failing (${this.queue.length} message(s) waiting): ${errorText(err)}`,
        );
        break;
      }
    }
  }

  private logDiscard(item: QueuedSend, reason: DiscardReason): void {
    this.logger.warn(`qqterm: ${item.label} discarded (${reason})`);
  }

  private breakChannel(err: unknown): 'unavailable' {
    const reason = errorText(err);
    this.logger.error(`qqterm: QQ channel is no longer usable (${reason})`);
    this.queue = [];
    for (const handler of this.brokenHandlers) handler(reason);
    return 'unavailable';
  }
}
