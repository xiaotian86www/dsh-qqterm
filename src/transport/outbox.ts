// Outbox：一条会话一条 FIFO，没有会话的共用一条；顺序、有效期与补发都归队列。
// 补发遇到仍 transient 就停在这条上；内容类或过期单条丢弃、不挡后面的。队列在内存里，不落盘。
import type { Logger } from '../types.ts';
import { errorMessage } from '../shared/utils.ts';
import { classifyDeliveryError, type ChannelFault } from './platform-port.ts';
import type { DropReason } from '../features/ports.ts';

export { classifyDeliveryError, type ChannelFault } from './platform-port.ts';

export const UNSCOPED_KEY = '';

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
  private readonly queues = new Map<string, QueuedSend[]>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly logger: Logger;
  private readonly classify: (err: unknown) => ChannelFault;
  private readonly onChannelBroken: ((reason: string) => void) | undefined;
  private flushing = false;

  public constructor(options: OutboxOptions) {
    this.logger = options.logger;
    this.classify = options.classify ?? classifyDeliveryError;
    this.onChannelBroken = options.onChannelBroken;
  }

  private hasPending(key?: string): boolean {
    return this.pendingCount(key) > 0;
  }

  public deliver(
    key: string,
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
    return this.onChain(key, () => this.attempt(key, item));
  }

  public async flush(): Promise<void> {
    if (this.flushing || this.queues.size === 0) return;
    this.flushing = true;
    try {
      for (const key of [...this.queues.keys()]) {
        await this.onChain(key, () => this.drain(key));
        if (this.queues.size === 0) return;
      }
    } finally {
      this.flushing = false;
    }
  }

  public clear(): void {
    if (this.queues.size > 0) this.logger.warn(`qqterm: dropping ${this.pendingCount()} queued message(s)`);
    this.queues.clear();
  }

  public pendingCount(key?: string): number {
    if (key !== undefined) return this.queues.get(key)?.length ?? 0;
    let total = 0;
    for (const queue of this.queues.values()) total += queue.length;
    return total;
  }

  private onChain<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const result = previous.then(() => task());
    const settled = result.then(() => {}, () => {});
    this.chains.set(key, settled);
    void settled.then(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
    return result;
  }

  private async attempt(key: string, item: QueuedSend): Promise<DeliveryOutcome> {
    if (isExpired(item, Date.now())) {
      this.logDiscard(item, 'expired');
      await item.onDiscard?.('expired');
      return 'expired';
    }
    if (this.hasPending(key)) {
      await this.enqueue(key, item);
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
      await this.enqueue(key, item);
      return 'queued';
    }
  }

  private async enqueue(key: string, item: QueuedSend): Promise<void> {
    let queue = this.queues.get(key);
    if (queue === undefined) {
      queue = [];
      this.queues.set(key, queue);
    }
    await this.purgeExpired(queue);
    if (queue.length >= MAX_PENDING) {
      const dropped = queue.shift();
      if (dropped !== undefined) {
        this.logDiscard(dropped, 'overflow');
        await dropped.onDiscard?.('overflow');
      }
    }
    queue.push(item);
  }

  private async purgeExpired(queue: QueuedSend[]): Promise<void> {
    const now = Date.now();
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      const item = queue[i]!;
      if (!isExpired(item, now)) continue;
      queue.splice(i, 1);
      this.logDiscard(item, 'expired');
      await item.onDiscard?.('expired');
    }
  }

  private async drain(key: string): Promise<void> {
    const queue = this.queues.get(key);
    if (queue === undefined) return;
    while (queue.length > 0) {
      const item = queue[0]!;
      if (isExpired(item, Date.now())) {
        queue.shift();
        this.logDiscard(item, 'expired');
        await item.onDiscard?.('expired');
        continue;
      }
      try {
        await item.run();
        queue.shift();
      } catch (err) {
        const failure = this.classify(err);
        if (failure === 'unavailable') {
          this.breakChannel(err);
          return;
        }
        if (failure === 'oversize' || failure === 'blocked') {
          queue.shift();
          this.logger.error(`qqterm: ${item.label} dropped after recovery (${failure}): ${errorText(err)}`);
          await item.onDiscard?.(failure);
          continue;
        }
        this.logger.warn(
          `qqterm: ${item.label} still failing (${queue.length} message(s) waiting): ${errorText(err)}`,
        );
        break;
      }
    }
    if (queue.length === 0) this.queues.delete(key);
  }

  private logDiscard(item: QueuedSend, reason: DiscardReason): void {
    this.logger.warn(`qqterm: ${item.label} discarded (${reason})`);
  }

  private breakChannel(err: unknown): 'unavailable' {
    const reason = errorText(err);
    this.logger.error(`qqterm: QQ channel is no longer usable (${reason})`);
    this.queues.clear();
    this.onChannelBroken?.(reason);
    return 'unavailable';
  }
}
