// Outbox：同一聊天只有一条发送 FIFO；顺序、有效期与补发都归队列。
// 补发遇到仍 transient 就停在这条上；内容类或过期单条丢弃、不挡后面的。队列在内存里，不落盘。
import type { Logger } from '../types.ts';
import { errorMessage } from '../features/shared/utils.ts';
import { classifyDeliveryError, type ChannelFault } from './platform-port.ts';
import type { DropReason } from '../features/ports.ts';

export { classifyDeliveryError, type ChannelFault } from './platform-port.ts';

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
  classify?: (err: unknown) => ChannelFault;
  onChannelBroken?: (reason: string) => void;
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
  private readonly classify: (err: unknown) => ChannelFault;
  private readonly onChannelBroken: ((reason: string) => void) | undefined;
  private flushing = false;

  public constructor(options: OutboxOptions) {
    this.logger = options.logger;
    this.classify = options.classify ?? classifyDeliveryError;
    this.onChannelBroken = options.onChannelBroken;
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
      const failure = this.classify(err);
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
        const failure = this.classify(err);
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
    this.onChannelBroken?.(reason);
    return 'unavailable';
  }
}
