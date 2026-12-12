/**
 * 交付物投递 — present 声明的文件在轮末发送到当前 QQ 会话
 *
 * 宿主契约：`deliverables/presented` 事件先于 turn/end 到达；文件按引用交付
 * （不复制内容），读取发生在投递时刻；外层轮次失败不撤销已完成的声明。
 *
 * 每个文件是队列里的一项：网络类失败由发送端口重试一次后补发，内容类失败
 * （拦截 / 超限 / 文件已不在）如实回执，最后聚合为一条文字提示。未送达的提示
 * 与正文同一条署名、分片与入队路径，不再自己拼一遍署名。
 */
import { basename } from 'node:path';
import type { QQTermConfig } from '../config.ts';
import type { SessionRecord } from '../session/index.ts';
import type { Logger } from '../types.ts';
import type { MediaSender } from '../media/send-media.ts';
import { ChannelError } from './channel.ts';
import type { PresentedFileRef } from './events.ts';
import { NO_TTL, type Outbound } from './send.ts';

/** 交付物只需要「按会话发一段提示」与「排进同一时间线」：署名、分片、入队都在发送端口里 */
export type DeliverablesSender = Pick<Outbound, 'sendText' | 'sendMedia'>;

/** 交付物投递器（outbound 路由只依赖此接口，便于测试注入） */
export interface DeliverablesDelivererLike {
  deliver(record: SessionRecord, files: PresentedFileRef[]): Promise<void>;
}

/** 未送达清单的文案；单文件补发失败时也复用它 */
function missedText(names: readonly string[]): string {
  return ['📎 已生成文件（未能直接发送）：', ...names.map((name) => `- ${name}`)].join('\n');
}

export class DeliverablesDeliverer implements DeliverablesDelivererLike {
  private readonly sender: DeliverablesSender;
  private readonly media: MediaSender;
  private readonly config: QQTermConfig;
  private readonly logger: Logger;

  public constructor(
    sender: DeliverablesSender,
    media: MediaSender,
    config: QQTermConfig,
    logger: Logger,
  ) {
    this.sender = sender;
    this.media = media;
    this.config = config;
    this.logger = logger;
  }

  /** 轮末投递一批声明文件：每个文件一项队列任务，未送达的聚合为一条文字提示 */
  public async deliver(record: SessionRecord, files: PresentedFileRef[]): Promise<void> {
    const limit = Math.max(1, this.config.sendFile.maxFiles);
    const missed: string[] = [];

    for (const [index, file] of files.entries()) {
      const display = basename(file.path);
      if (index >= limit) {
        missed.push(`${display}（超出单轮投递上限，未发送）`);
        continue;
      }
      const fate = await this.sender.sendMedia(
        record.sessionId,
        async () => {
          const result = await this.media.send(file.path);
          if (result.outcome === 'missing') {
            // 文件在声明后被删或挪走：不是网络问题，补发也不会好
            throw new ChannelError(`file missing: ${file.path}`, 'blocked');
          }
          this.logger.info(`qqterm: 交付物已发送 ${display} (${result.size} bytes)`);
        },
        (fault) => {
          this.logger.warn(`qqterm: 交付物补发时被丢弃 ${display} (${fault})`);
          void this.sender.sendText(missedText([display]), NO_TTL, record.sessionId);
        },
      );
      if (fate.state === 'undelivered') {
        this.logger.warn(`qqterm: 交付物未送达 ${display} (${fate.reason})`);
        missed.push(display);
      }
    }

    if (missed.length > 0) {
      const fate = await this.sender.sendText(missedText(missed), NO_TTL, record.sessionId);
      if (fate.state === 'undelivered') {
        this.logger.error(`qqterm: deliverables notice not delivered (${fate.reason})`);
      }
    }
    this.logger.debug(`qqterm: deliverables delivered missed=${missed.length}`);
  }
}
