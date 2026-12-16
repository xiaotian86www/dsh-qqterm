export class OutboundImages {
    bot;
    target;
    constructor(bot, peer) {
        this.bot = bot;
        this.target = { scope: 'c2c', targetId: peer };
    }
    async send(bytes) {
        await this.bot.sendImage(this.target, { buffer: Buffer.from(bytes) });
    }
}
//# sourceMappingURL=outbound-images.js.map