export class OutboundImages {
    bot;
    target;
    constructor(bot, peer) {
        this.bot = bot;
        this.target = { scope: 'c2c', targetId: peer };
    }
    async send(_mediaType, bytes) {
        // QQ 按字节识别图片；MIME 只保留在端口上，不参与上传。
        await this.bot.sendImage(this.target, { buffer: Buffer.from(bytes) });
    }
}
//# sourceMappingURL=outbound-images.js.map