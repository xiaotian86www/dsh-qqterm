import type { ReplyTarget } from '../types.ts';

export interface ImageSenderLike {
  sendImage(
    target: ReplyTarget,
    source: { buffer: Buffer },
  ): Promise<unknown>;
}

export class OutboundImages {
  private readonly bot: ImageSenderLike;
  private readonly target: ReplyTarget;

  public constructor(bot: ImageSenderLike, peer: string) {
    this.bot = bot;
    this.target = { scope: 'c2c', targetId: peer };
  }

  public async send(bytes: Uint8Array): Promise<void> {
    await this.bot.sendImage(this.target, { buffer: Buffer.from(bytes) });
  }
}
