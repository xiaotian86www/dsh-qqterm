/** present 声明的文件在轮末按引用投递；只排进发送端口，不自己署名。 */
import { basename } from 'node:path';
import { originOf } from "./send.js";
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
            if (!notice.accepted)
                this.logger.error(`qqterm: deliverables notice not delivered (${notice.reason})`);
        }
        this.logger.debug(`qqterm: deliverables delivered missed=${missed.length}`);
    }
}
//# sourceMappingURL=deliverables.js.map