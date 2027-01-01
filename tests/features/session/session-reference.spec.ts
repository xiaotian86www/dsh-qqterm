import { describe, expect, it, vi } from 'vitest';
import { sessionReferenceToken, translateSessionReferences } from '../../../src/features/session/session-reference.ts';
import type { SessionReferencesLike } from '../../../src/features/host-port.ts';

const SID = 's:abcdef12';
const MENTION = '@[目标会话](dsh-session:eyJpZCI6IngifQ)';

describe('sessionReferenceToken — 通用表达只有一处', () => {
  it('渲染成 @s:短id 并留一个尾随空格', () => {
    expect(sessionReferenceToken(SID)).toBe('@s:abcdef12 ');
  });
});

describe('translateSessionReferences — 识别与替换都交给宿主', () => {
  it('宿主不支持时原样返回', async () => {
    expect(await translateSessionReferences('看 @s:abcdef12', undefined, SID)).toBe('看 @s:abcdef12');
  });

  it('转发原会话与正文，结果原样返回', async () => {
    const resolve = vi.fn(async () => `看 ${MENTION}`);
    const refs: SessionReferencesLike = { resolve };
    expect(await translateSessionReferences('看 @s:abcdef12', refs, SID)).toBe(`看 ${MENTION}`);
    expect(resolve).toHaveBeenCalledWith(SID, '看 @s:abcdef12');
  });
});
