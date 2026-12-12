/** present 声明的文件在轮末按引用投递；只排进发送端口，不自己署名。 */
import { basename } from 'node:path';
import type { QQTermConfig } from '../config.ts';
import type { SessionRecord } from '../session/index.ts';
import type { Logger } from '../types.ts';
import type { MediaSender } from '../media/send-media.ts';
import type { PresentedFileRef } from './events.ts';
import { originOf, type Outbound } from './send.ts';

export type DeliverablesSender = Pick<Outbound, 'send'>;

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
      // 文件在声明后被删或挪走：补发也不会好，单独列进「未能直接发送」，不当作发送失败
      let missing = false;
      const result = await this.sender.send(originOf(record.sessionId), {
        kind: 'media',
        name: display,
        run: async () => {
          const outcome = await this.media.send(file.path);
          if (outcome.outcome === 'missing') {
            missing = true;
            return;
          }
          this.logger.info(`qqterm: 交付物已发送 ${display} (${outcome.size} bytes)`);
        },
      });
      if (missing) {
        missed.push(display);
        continue;
      }
      if (!result.accepted) {
        // 丢弃告知由投递层发，这里只记账
        this.logger.warn(`qqterm: 交付物未送达 ${display} (${result.reason})`);
      }
    }

    if (missed.length > 0) {
      const notice = await this.sender.send(originOf(record.sessionId), {
        kind: 'text',
        markdown: missedText(missed),
      });
      if (!notice.accepted) this.logger.error(`qqterm: deliverables notice not delivered (${notice.reason})`);
    }
    this.logger.debug(`qqterm: deliverables delivered missed=${missed.length}`);
  }
}
