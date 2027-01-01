import type { SessionReferencesLike } from '../host-port.ts';

/** 末尾留一个空格，用户可以直接接着写正文 */
export function sessionReferenceToken(sessionId: string): string {
  return `@${sessionId} `;
}

export async function translateSessionReferences(
  text: string,
  references: SessionReferencesLike | undefined,
  sessionId: string,
): Promise<string> {
  if (references === undefined) return text;
  return references.resolve(sessionId, text);
}
