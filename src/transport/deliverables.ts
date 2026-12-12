/** present 声明的文件在轮末按引用投递；只排进发送端口，不自己署名。 */
import { basename } from 'node:path';
import type { QQTermConfig } from '../config.ts';
import type { SessionRecord } from '../session/index.ts';
import type { Logger } from '../types.ts';
import type { MediaSender } from '../media/send-media.ts';
import { ChannelError } from './channel.ts';
import type { PresentedFileRef } from './events.ts';
import { NO_TTL, type Outbound } from './send.ts';

export type DeliverablesSender = Pick<Outbound, 'sendText' | 'sendTask'>;

export interface DeliverablesDelivererLike {
  deliver(record: SessionRecord, files: PresentedFileRef[]): Promise<void>;
}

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

  public async deliver(record: SessionRecord, files: PresentedFileRef[]): Promise<void> {
    const limit = Math.max(1, this.config.sendFile.maxFiles);
    const missed: string[] = [];

    for (const [index, file] of files.entries()) {
      const display = basename(file.path);
      if (index >= limit) {
        missed.push(`${display}（超出单轮投递上限，未发送）`);
        continue;
      }
      const fate = await this.sender.sendTask(
        record.sessionId,
        `file ${display}`,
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
