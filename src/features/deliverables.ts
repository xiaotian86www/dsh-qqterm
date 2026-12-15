/** present 声明的文件在轮末按引用投递；只排进发送端口，不自己署名。 */
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import type { QQTermConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import type { PresentedFileRef } from './events.ts';
import type { OutboundPort } from './ports.ts';
import type { SessionPresenter } from './session-source.ts';

export type DeliverablesSender = Pick<OutboundPort, 'text' | 'file'>;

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

export class DeliverablesDeliverer {
  private readonly sender: DeliverablesSender;
  private readonly config: QQTermConfig;
  private readonly logger: Logger;
  private readonly present: SessionPresenter;

  public constructor(
    sender: DeliverablesSender,
    config: QQTermConfig,
    logger: Logger,
    present: SessionPresenter,
  ) {
    this.sender = sender;
    this.config = config;
    this.logger = logger;
    this.present = present;
  }

  public async deliver(sessionId: string, files: PresentedFileRef[]): Promise<void> {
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
      this.sender.file(file.path);
    }

    if (missed.length > 0) this.sender.text(this.present(sessionId, missedText(missed)));
    this.logger.debug(`qqterm: deliverables delivered missed=${missed.length}`);
  }
}
