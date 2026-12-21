import { commandLinkRaw } from '../format/inline.ts';

/** 命令回执等一次性文案的有效期：过了这段时间再发只会造成误解。 */
export const RECEIPT_TTL_MS = 2 * 60 * 1000;

export function defaultActionLink(command: string): string {
  return commandLinkRaw(command, '设为默认');
}
