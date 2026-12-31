import type { Logger } from '../types.ts';
import { createOutbound as createOutboundDetail, type Outbound } from './send.ts';

export type { ChannelFault, PlatformPort } from './platform-port.ts';
export type { Outbound, OutboundDeps, OutboundPorts } from './send.ts';
export { Outbox, type OutboxDeps, type OutboxOptions } from './outbox.ts';
export type { DropReason } from '../features/index.ts';

/** 装配只拿到投递层生命周期与公共端口，不接触单测用的发送结局面。 */
export function createOutbound(logger?: Logger): Outbound {
  return createOutboundDetail(logger);
}
