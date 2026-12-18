import { commandLinkRaw } from "../format/inline.js";
/** 命令回执等一次性文案的有效期：过了这段时间再发只会造成误解。 */
export const RECEIPT_TTL_MS = 2 * 60 * 1000;
/** 设置类回执里补写默认值的统一入口。 */
export function defaultActionLink(command) {
    return commandLinkRaw(command, '设为默认');
}
//# sourceMappingURL=receipt.js.map