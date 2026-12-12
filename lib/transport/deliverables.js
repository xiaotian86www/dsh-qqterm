/** present 声明的文件在轮末按引用投递；只排进发送端口，不自己署名。 */
import { basename } from 'node:path';
import { ChannelError } from "./channel.js";
import { NO_TTL } from "./send.js";
function missedText(names) {
    return ['📎 已生成文件（未能直接发送）：', ...names.map((name) => `- ${name}`)].join('\n');
}
export class DeliverablesDeliverer {
    sender;
    media;
    config;
    logger;
    constructor(sender, media, config, logger) {
        this.sender = sender;
        this.media = media;
        this.config = config;
        this.logger = logger;
    }
    async deliver(record, files) {
        const limit = Math.max(1, this.config.sendFile.maxFiles);
        const missed = [];
        for (const [index, file] of files.entries()) {
            const display = basename(file.path);
            if (index >= limit) {
                missed.push(`${display}（超出单轮投递上限，未发送）`);
                continue;
            }
            const fate = await this.sender.sendTask(record.sessionId, `file ${display}`, async () => {
                const result = await this.media.send(file.path);
                if (result.outcome === 'missing') {
                    // 文件在声明后被删或挪走：不是网络问题，补发也不会好
                    throw new ChannelError(`file missing: ${file.path}`, 'blocked');
                }
                this.logger.info(`qqterm: 交付物已发送 ${display} (${result.size} bytes)`);
            }, (fault) => {
                this.logger.warn(`qqterm: 交付物补发时被丢弃 ${display} (${fault})`);
                void this.sender.sendText(missedText([display]), NO_TTL, record.sessionId);
            });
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
//# sourceMappingURL=deliverables.js.map