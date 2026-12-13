/** present 声明的文件在轮末按引用投递；只排进发送端口，不自己署名。 */
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import type { QQTermConfig } from '../config.ts';
import type { SessionRecord } from '../session/index.ts';
import type { Logger } from '../types.ts';
import type { PresentedFileRef } from './events.ts';
import type { Send } from '../ports/send.ts';

export type DeliverablesSender = Pick<Send, 'text' | 'file'>;

export interface DeliverablesDelivererLike {
  deliver(record: SessionRecord, files: PresentedFileRef[]): Promise<void>;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function missedText(names: readonly string[]): string {
  return ['📎 已生成文件（未能直接发送）：', ...names.map((name) => `- ${name}`)].join('\n');
}

export class DeliverablesDeliverer implements DeliverablesDelivererLike {
  private readonly sender: DeliverablesSender;
  private readonly config: QQTermConfig;
  private readonly logger: Logger;

  public constructor(sender: DeliverablesSender, config: QQTermConfig, logger: Logger) {
    this.sender = sender;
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
      // 声明时就不在的文件由功能层先判，单独列进「未能直接发送」；排队期间消失归投递层记日志
      if (!isFile(file.path)) {
        missed.push(display);
        continue;
      }
      const result = await this.sender.file(record.sessionId, file.path);
      if (result.accepted) {
        this.logger.info(`qqterm: 交付物已交给发送端口 ${display}`);
      } else {
        // 丢弃告知由投递层发，这里只记账
        this.logger.warn(`qqterm: 交付物未送达 ${display} (${result.reason})`);
      }
    }

    if (missed.length > 0) {
      const notice = await this.sender.text(record.sessionId, missedText(missed));
      if (!notice.accepted) this.logger.error(`qqterm: deliverables notice not delivered (${notice.reason})`);
    }
    this.logger.debug(`qqterm: deliverables delivered missed=${missed.length}`);
  }
}
