// 图片发送适配器：把已经成形的图片字节交给平台的 sendImage，只负责绑定目标聊天。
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
    // QQ 按字节识别图片，格式不进调用参数。
    await this.bot.sendImage(this.target, { buffer: Buffer.from(bytes) });
  }
}
