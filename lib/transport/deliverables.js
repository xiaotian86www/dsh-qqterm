/**
 * 交付物投递 — present 声明的文件在轮末发送到当前 QQ 会话
 *
 * 宿主契约：`deliverables/presented` 事件先于 turn/end 到达；文件按引用交付
 * （不复制内容），读取发生在投递时刻；外层轮次失败不撤销已完成的声明。
 * 每个文件独立投递，失败降级为文字提示，不阻断其余文件。
 *
 * 未送达的提示走发送端口（带会话）：与非当前会话正文同一条署名、分片与入队
 * 路径，不再自己拼一遍署名。
 */
import { basename } from 'node:path';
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
    /** 轮末投递一批声明文件：逐个发送，未送达的聚合为一条文字提示 */
    async deliver(record, files) {
        const limit = Math.max(1, this.config.sendFile.maxFiles);
        const missed = [];
        let sent = 0;
        for (const [index, file] of files.entries()) {
            const display = basename(file.path);
            if (index >= limit) {
                missed.push(`${display}（超出单轮投递上限，未发送）`);
                continue;
            }
            const result = await this.media.send(file.path);
            if (result.outcome === 'sent') {
                sent++;
                this.logger.info(`qqterm: 交付物已发送 ${display} (${result.size} bytes)`);
            }
            else if (result.outcome === 'failed') {
                this.logger.warn(`qqterm: 交付物发送失败 ${display}: ${result.error}`);
                missed.push(display);
            }
            else {
                missed.push(display);
            }
        }
        if (missed.length > 0) {
            const text = ['📎 已生成文件（未能直接发送）：', ...missed.map((name) => `- ${name}`)].join('\n');
            const fate = await this.sender.sendText(text, record.sessionId);
            if (fate.state === 'undelivered') {
                this.logger.error(`qqterm: deliverables notice not delivered (${fate.reason})`);
            }
        }
        this.logger.debug(`qqterm: deliverables delivered sent=${sent} missed=${missed.length}`);
    }
}
//# sourceMappingURL=deliverables.js.map