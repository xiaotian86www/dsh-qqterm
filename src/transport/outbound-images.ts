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

  public async send(_mediaType: string, bytes: Uint8Array): Promise<void> {
    // QQ 按字节识别图片；MIME 只保留在端口上，不参与上传。
    await this.bot.sendImage(this.target, { buffer: Buffer.from(bytes) });
  }
}
