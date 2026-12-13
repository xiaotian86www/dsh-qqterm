/** present 声明的文件在轮末按引用投递；只排进发送端口，不自己署名。 */
import { statSync } from 'node:fs';
import { basename } from 'node:path';
function isFile(path) {
    try {
        return statSync(path).isFile();
    }
    catch {
        return false;
    }
}
function missedText(names) {
    return ['📎 已生成文件（未能直接发送）：', ...names.map((name) => `- ${name}`)].join('\n');
}
export class DeliverablesDeliverer {
    sender;
    config;
    logger;
    constructor(sender, config, logger) {
        this.sender = sender;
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
            // 声明时就不在的文件由功能层先判，单独列进「未能直接发送」；排队期间消失归投递层记日志
            if (!isFile(file.path)) {
                missed.push(display);
                continue;
            }
            const result = await this.sender.file(record.sessionId, file.path);
            if (result.accepted) {
                this.logger.info(`qqterm: 交付物已交给发送端口 ${display}`);
            }
            else {
                // 丢弃告知由投递层发，这里只记账
                this.logger.warn(`qqterm: 交付物未送达 ${display} (${result.reason})`);
            }
        }
        if (missed.length > 0) {
            const notice = await this.sender.text(record.sessionId, missedText(missed));
            if (!notice.accepted)
                this.logger.error(`qqterm: deliverables notice not delivered (${notice.reason})`);
        }
        this.logger.debug(`qqterm: deliverables delivered missed=${missed.length}`);
    }
}
//# sourceMappingURL=deliverables.js.map