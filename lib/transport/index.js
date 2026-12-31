import { createOutbound as createOutboundDetail } from "./send.js";
export { Outbox } from "./outbox.js";
/** 装配只拿到投递层生命周期与公共端口，不接触单测用的发送结局面。 */
export function createOutbound(logger) {
    return createOutboundDetail(logger);
}
//# sourceMappingURL=index.js.map