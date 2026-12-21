import type { Frame } from './content.ts';
import type { DropReason } from '../features/index.ts';

// 通道语言：transient 还能再试；blocked / oversize 重发没有意义；unavailable 整条通道不可用。
export type ChannelFault = Exclude<DropReason, 'expired' | 'overflow'>;

/** 帧里没有目标：发给谁由平台适配器在创建时绑定。 */
export interface PlatformPort {
  readonly capacity: number;
  send(frame: Frame): Promise<void>;
  /** 只有绑定用户能驱动交互。 */
  isOwner(clicker: string | undefined): boolean;
  classify(err: unknown): ChannelFault;
  /** 这类故障是否告知用户、怎么说；undefined 表示不告知。 */
  noticeFor(fault: ChannelFault): string | undefined;
}
