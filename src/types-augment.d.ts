/** 为 @tencent-connect/qqbot-nodejs 的 MiddlewareState 补充项目中间件填充的字段类型。 */
import '@tencent-connect/qqbot-nodejs';
import type { DownloadedFile } from './platform/attachment.ts';

declare module '@tencent-connect/qqbot-nodejs' {
  interface MiddlewareState {
    /** attachmentProcessor 下载到本地的当前消息附件结果 */
    downloadedFiles?: DownloadedFile[];
    /** attachmentProcessor 下载到本地的引用消息附件结果 */
    downloadedQuoteFiles?: DownloadedFile[];
  }
}
