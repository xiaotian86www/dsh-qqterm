// 同一聊天只有一条发送 FIFO，队列只在内存里；补发遇到仍 transient 就停在这条上，内容类失败或过期单条丢弃、不挡后面的。
import type { Logger } from '../types.ts';
import { errorMessage } from '../errors.ts';
import type { ChannelFault } from './platform-port.ts';
import type { DropReason } from '../features/index.ts';

export type { ChannelFault } from './platform-port.ts';

const MAX_PENDING = 200;
const RETRY_INITIAL_MS = 1000;
const RETRY_MAX_MS = 30_000;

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
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryDelay = RETRY_INITIAL_MS;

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
    if (this.flushing) return;
    this.flushing = true;
    this.cancelRetry();
    try {
      await this.onChain(() => this.drain());
    } finally {
      this.flushing = false;
      if (this.queue.length > 0) this.scheduleRetry();
      else this.resetRetry();
    }
  }

  /** 等待发送链稳定；期间自动重试接入的发送也要等完，不会主动补发队列。 */
  public async settle(): Promise<void> {
    for (;;) {
      const current = this.chain;
      await current;
      if (current === this.chain) return;
    }
  }

  /** 渠道永久不可用时通知；装配根据此走正常停止流程。 */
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
    this.resetRetry();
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
        // 首次失败只给一次即时重试；之后仍失败就入队，由队列自行退避重试，补发阶段不再即时重试。
        this.logger.warn(`qqterm: ${item.label} failed, retrying once: ${errorMessage(err)}`);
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
        this.logger.warn(`qqterm: ${item.label} not delivered (${failure}): ${errorMessage(err)}`);
        return failure;
      }
      this.logger.error(`qqterm: ${item.label} failed, queued for retry: ${errorMessage(err)}`);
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
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== undefined || this.queue.length === 0) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.flush().catch((err: unknown) => {
        this.logger.error(`qqterm: queued delivery retry failed: ${errorMessage(err)}`);
      });
    }, delay);
    this.retryTimer.unref?.();
  }

  private cancelRetry(): void {
    if (this.retryTimer === undefined) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private resetRetry(): void {
    this.cancelRetry();
    this.retryDelay = RETRY_INITIAL_MS;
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
        this.retryDelay = RETRY_INITIAL_MS;
      } catch (err) {
        const failure = this.fault(err);
        if (failure === 'unavailable') {
          this.breakChannel(err);
          return;
        }
        if (failure === 'oversize' || failure === 'blocked') {
          this.queue.shift();
          this.logger.error(`qqterm: ${item.label} dropped after recovery (${failure}): ${errorMessage(err)}`);
          await item.onDiscard?.(failure);
          continue;
        }
        this.logger.warn(
          `qqterm: ${item.label} still failing (${this.queue.length} message(s) waiting): ${errorMessage(err)}`,
        );
        break;
      }
    }
  }

  private logDiscard(item: QueuedSend, reason: DiscardReason): void {
    this.logger.warn(`qqterm: ${item.label} discarded (${reason})`);
  }

  private breakChannel(err: unknown): 'unavailable' {
    const reason = errorMessage(err);
    this.logger.error(`qqterm: QQ channel is no longer usable (${reason})`);
    this.queue = [];
    this.resetRetry();
    for (const handler of this.brokenHandlers) handler(reason);
    return 'unavailable';
  }
}
