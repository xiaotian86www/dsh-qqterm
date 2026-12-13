/** 发送端口：功能层声明「发什么、算到哪条会话」，投递层实现切分、排队、重试与终态。 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';

export type DropReason = 'transient' | 'blocked' | 'oversize' | 'unavailable' | 'expired' | 'overflow';

/**
 * 投递层的交接结果：accepted 表示它接过去了（已发、已排队或按规则静默结束），
 * 功能层不需要再收尾；accepted:false 表示内容被拒，原因可能影响功能层的说法。
 */
export type SendResult =
  | { readonly accepted: true; readonly sent: boolean }
  | { readonly accepted: false; readonly reason: DropReason };

export interface Send {
  /**
   * 正文；sessionId 是队列归属，没有归属传 undefined。
   * 有 keyboard 就是卡片：整帧不切分，等用户点击；ttlMs 不填表示不过期。
   */
  text(
    sessionId: string | undefined,
    markdown: string,
    keyboard?: InlineKeyboard,
    ttlMs?: number,
  ): Promise<SendResult>;
  /**
   * 本地文件；路径即内容，文件名从路径取，排队轮到时才读取。
   * 轮到发送时文件已消失由投递层记日志并按已接手结束，不向功能层回报。
   */
  file(sessionId: string | undefined, path: string): Promise<SendResult>;
  /**
   * 图片；mediaType 是图片 MIME，bytes 是内容。
   * 投递层只按字节发送，不据此改写内容。
   */
  image(sessionId: string | undefined, mediaType: string, bytes: Uint8Array): Promise<SendResult>;
}

/** 没有会话归属、按回执有效期发送的便捷形态（命令回复、公告）。 */
export type SendText = (markdown: string, ttlMs?: number) => Promise<void>;
