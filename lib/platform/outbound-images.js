export class OutboundImages {
    bot;
    target;
    constructor(bot, peer) {
        this.bot = bot;
        this.target = { scope: 'c2c', targetId: peer };
    }
    async send(bytes) {
        // QQ 按字节识别图片，格式不进调用参数。
        await this.bot.sendImage(this.target, { buffer: Buffer.from(bytes) });
    }
}
//# sourceMappingURL=outbound-images.js.map