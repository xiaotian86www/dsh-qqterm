/**
 * Outbox — 出站队列：一条会话一条 FIFO，没有会话的共用一条
 *
 * 所有发到 QQ 的文本都经过这里：顺序、有效期与补发都由队列管，调用方不再自己
 * 判断「现在能不能发」。
 *
 *   1. 同一会话（或同属「没有会话」）的消息按提交顺序串行：前一条没结束，后一条等着；
 *   2. 队里没有积压就试一次；暂不可用就留在队里，按原顺序等信号补发
 *      （网络抖动的重试在传输层，队列不再重试一遍）；
 *   3. 队里有积压时，新消息直接排到队尾（不再试着发，避免越过积压）；
 *   4. flush 也在同一条 FIFO 上补发，不会与在途消息交错。
 *
 * 有效期由生产者给：入队时算死截止时间，之后不再延长。两个判定点：
 *   - 入队瞬间已经过期：直接丢弃，返回 expired，不占队列；
 *   - 每次出队准备发送前：跳过过期项、继续下一条，不阻塞队首。
 * 过期只记日志并回调 onDiscard('expired')，不发用户提示——几分钟后才说「这条
 * 没送到」比不说更吵。
 *
 * 确定性失败不入队：内容类（超长 / 风控）原样交给调用方降级；鉴权类说明整条
 * 渠道失效，交给 onChannelBroken 释放全部持有的会话。补发时才被判死的那条，
 * 由 onDiscard 告知用户（消息本身送不到了，但事实不能也吞掉）。
 *
 * 「什么错误算哪一类」属于通道，码表在 channel.ts；这里只消费分类结果。
 */
import type { Logger } from '../types.ts';
import { errorMessage } from '../shared/utils.ts';
import { classifyDeliveryError, type ChannelFault } from './channel.ts';

/** 失败分类与码表在通道层；再导出一次，供队列的使用方（含测试）拿同一份 */
export { classifyDeliveryError, type ChannelFault } from './channel.ts';

/** 没有会话归属的消息（命令回复、公告、入站兜底）共用的队列键 */
export const UNSCOPED_KEY = '';

/** 每条队列最多留多少条：溢出时先清过期的，再丢最旧的一条 */
const MAX_PENDING = 200;

/**
 * deliver 的结果：只有 sent/queued 是正常路径，其余交给调用方降级。
 * 渠道失效就叫 unavailable——与 ChannelFault 同名同义，不为同一个事实再起一个名字。
 */
export type DeliveryOutcome =
  | 'sent'
  | 'queued'
  | 'expired'
  | 'oversize'
  | 'blocked'
  | 'unavailable';

/** 队列丢掉一条的原因：内容类失败、过期、队列溢出 */
export type DiscardReason = ChannelFault | 'expired' | 'overflow';

/** 一条消息在队列里被丢掉时的告知（用它自己的投递目标说一句事实） */
export type DiscardNotice = (reason: DiscardReason) => Promise<void> | void;

/** 一次投递的队列选项 */
export interface DeliverOptions {
  /** 从这次投递算起的有效期；到了就丢，不再发 */
  ttlMs?: number;
  /** 队列侧丢弃（过期、溢出、补发时判死）时回调 */
  onDiscard?: DiscardNotice;
}

/** 排队等待补发的一条 */
interface QueuedSend {
  label: string;
  run: () => Promise<unknown>;
  /** 入队时算死的截止时间；undefined 表示不过期 */
  expiresAt?: number;
  onDiscard?: DiscardNotice;
}

export interface OutboxOptions {
  logger: Logger;
  /** 覆盖默认分类（单测注入确定结果） */
  classify?: (err: unknown) => ChannelFault;
  /** 渠道级失效（鉴权失败）：调用方在此释放全部持有并停用渠道 */
  onChannelBroken?: (reason: string) => void;
}

function errorText(err: unknown): string {
  return errorMessage(err);
}

function isExpired(item: QueuedSend, now: number): boolean {
  return item.expiresAt !== undefined && now >= item.expiresAt;
}

/**
 * 出站投递队列。
 *
 * 队列在内存里（重启即丢），键是会话 id（没有会话用 UNSCOPED_KEY）：同一会话的
 * 消息保持原顺序，不同会话互不阻塞。它是「这条消息还没送到」，不是「会话状态」，
 * 所以不落盘。
 */
export class Outbox {
  private readonly queues = new Map<string, QueuedSend[]>();
  /** 每会话 FIFO：已经排上队的发送按它串行，flush 也在同一条链上 */
  private readonly chains = new Map<string, Promise<void>>();
  private readonly logger: Logger;
  private readonly classify: (err: unknown) => ChannelFault;
  private readonly onChannelBroken: ((reason: string) => void) | undefined;
  /** 冲刷中（ready 与入站消息可能同时触发） */
  private flushing = false;

  public constructor(options: OutboxOptions) {
    this.logger = options.logger;
    this.classify = options.classify ?? classifyDeliveryError;
    this.onChannelBroken = options.onChannelBroken;
  }

  /** 该会话（或缺省时任意会话）还有消息在等 */
  private hasPending(key?: string): boolean {
    return this.pendingCount(key) > 0;
  }

  /**
   * 发送一条：排在所属会话 FIFO 上；队里已有积压就直接排到队尾。
   * 成功返回 sent；暂不可用或队尾有积压返回 queued；过期返回 expired；
   * 内容类失败原样返回，由调用方决定切分还是发替代消息；鉴权失败触发渠道释放。
   */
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

  /**
   * 冲刷队列：按会话、按原顺序补发。
   *
   * 遇到仍然暂不可用就停在这条上（网络没回来，继续发只会更糟）；内容类失败或
   * 过期单条丢弃、不挡后面的消息，并让这条消息的 onDiscard 说一句事实。鉴权失败
   * 直接清队并释放渠道。
   */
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

  /** 渠道没了：队列里的消息再也不会送达，直接丢掉 */
  public clear(): void {
    if (this.queues.size > 0) this.logger.warn(`qqterm: dropping ${this.pendingCount()} queued message(s)`);
    this.queues.clear();
  }

  /** 等待中的条数（日志与测试用）；给 key 就只数这个会话 */
  public pendingCount(key?: string): number {
    if (key !== undefined) return this.queues.get(key)?.length ?? 0;
    let total = 0;
    for (const queue of this.queues.values()) total += queue.length;
    return total;
  }

  /** 把一段工作排到 key 的 FIFO 末尾；前一段失败不挡后一段 */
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

  /** 在当前 FIFO 位置上真正尝试一次投递 */
  private async attempt(key: string, item: QueuedSend): Promise<DeliveryOutcome> {
    // 入队前就过期：不占队列，也不试发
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

  /** 排队：先清过期项，再按上限丢最旧的，最后追加到队尾 */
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

  /** 清掉已经过期的条目；只从队列里删，不删空的 key（后面还要 push） */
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

  /** 在 FIFO 上清空一个会话的积压 */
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
