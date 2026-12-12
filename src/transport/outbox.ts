/**
 * Outbox — 出站队列：一条会话一条 FIFO
 *
 * 出站的两个问题其实是一个——「同一会话的消息不能交错」与「发不出去的消息不能
 * 丢」。所以顺序与补发都由队列管，路由器不再另维护一条发送链：
 *
 *   1. 所有发送都排进所属会话的 FIFO：前一条没结束，后一条等着；
 *   2. 队里没有积压就试一次；暂不可用就留在队里，按原顺序等信号补发
 *      （网络抖动的重试在传输层，队列不再重试一遍）；
 *   3. 队里有积压时，新消息直接排到队尾（不再试着发，避免越过积压）；
 *   4. flush 也在同一条 FIFO 上补发，不会与在途消息交错。
 *
 * 确定性失败不入队：内容类（超长 / 风控）原样交给调用方降级；鉴权类说明整条
 * 渠道失效，交给 onChannelBroken 释放全部持有的会话。补发时才被判死的那条，
 * 由 onDrop 告知用户（消息本身送不到了，但事实不能也吞掉）。
 *
 * 「什么错误算哪一类」属于通道，码表在 channel.ts；这里只消费分类结果。
 */
import type { Logger } from '../types.ts';
import { errorMessage } from '../shared/utils.ts';
import { classifyDeliveryError, type ChannelFault } from './channel.ts';

/** 失败分类与码表在通道层；再导出一次，供队列的使用方（含测试）拿同一份 */
export { classifyDeliveryError, type ChannelFault } from './channel.ts';

/** deliver 的结果：只有 sent/queued 是正常路径，其余交给调用方降级 */
export type DeliveryOutcome = 'sent' | 'queued' | 'oversize' | 'blocked' | 'broken';

/** 一条消息注定送不到时的告知（用它自己的投递目标说一句事实） */
export type DropNotice = (fault: ChannelFault) => Promise<void> | void;

/** 排队等待补发的一条 */
interface QueuedSend {
  tag: string;
  run: () => Promise<unknown>;
  onDrop?: DropNotice;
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

/**
 * 出站投递队列。
 *
 * 队列在内存里（重启即丢），键是会话 id：同一会话的消息保持原顺序，不同会话
 * 互不阻塞。它是「这条消息还没送到」，不是「会话状态」，所以不落盘。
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

  /** 直接排队，不尝试发送（前一条已经证明网络不通） */
  private enqueue(key: string, tag: string, run: () => Promise<unknown>, onDrop?: DropNotice): void {
    const item: QueuedSend = onDrop === undefined ? { tag, run } : { tag, run, onDrop };
    const queue = this.queues.get(key);
    if (queue === undefined) {
      this.queues.set(key, [item]);
    } else {
      queue.push(item);
    }
  }

  /**
   * 发送一条：排在所属会话 FIFO 上；队里已有积压就直接排到队尾。
   * 成功返回 sent；暂不可用入队返回 queued；内容类失败原样返回，由调用方决定
   * 切分还是发替代消息；鉴权失败触发渠道释放。
   */
  public deliver(
    key: string,
    tag: string,
    run: () => Promise<unknown>,
    onDrop?: DropNotice,
  ): Promise<DeliveryOutcome> {
    return this.onChain(key, () => this.attempt(key, tag, run, onDrop));
  }

  /**
   * 非文本工作（图片、文件）也排在同一条 FIFO 上：队里已有积压时排到队尾，
   * 避免抢在还没送出的正文前面。
   */
  public order(key: string, tag: string, task: () => Promise<unknown>): Promise<'sent' | 'queued'> {
    return this.onChain(key, async () => {
      if (this.hasPending(key)) {
        this.enqueue(key, tag, task);
        return 'queued';
      }
      await task();
      return 'sent';
    });
  }

  /**
   * 冲刷队列：按会话、按原顺序补发。
   *
   * 遇到仍然暂不可用就停在这条上（网络没回来，继续发只会更糟）；内容类失败
   * 单条丢弃、不挡后面的消息，并让这条消息的 onDrop 说一句事实。鉴权失败直接
   * 清队并释放渠道。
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
  private async attempt(
    key: string,
    tag: string,
    run: () => Promise<unknown>,
    onDrop?: DropNotice,
  ): Promise<DeliveryOutcome> {
    if (this.hasPending(key)) {
      this.enqueue(key, tag, run, onDrop);
      return 'queued';
    }

    try {
      await run();
      return 'sent';
    } catch (err) {
      const failure = this.classify(err);
      if (failure === 'unavailable') return this.breakChannel(err);
      if (failure !== 'transient') {
        this.logger.warn(`qqterm: ${tag} rejected by QQ (${failure}): ${errorText(err)}`);
        return failure;
      }
      this.logger.error(`qqterm: ${tag} failed, queued until the channel recovers: ${errorText(err)}`);
      this.enqueue(key, tag, run, onDrop);
      return 'queued';
    }
  }

  /** 在 FIFO 上清空一个会话的积压 */
  private async drain(key: string): Promise<void> {
    const queue = this.queues.get(key);
    if (queue === undefined) return;
    while (queue.length > 0) {
      const item = queue[0]!;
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
          this.logger.error(`qqterm: ${item.tag} dropped after recovery (${failure}): ${errorText(err)}`);
          await item.onDrop?.(failure);
          continue;
        }
        this.logger.warn(
          `qqterm: ${item.tag} still failing (${queue.length} message(s) waiting): ${errorText(err)}`,
        );
        break;
      }
    }
    if (queue.length === 0) this.queues.delete(key);
  }

  private breakChannel(err: unknown): 'broken' {
    const reason = errorText(err);
    this.logger.error(`qqterm: QQ channel is no longer usable (${reason})`);
    this.queues.clear();
    this.onChannelBroken?.(reason);
    return 'broken';
  }
}
