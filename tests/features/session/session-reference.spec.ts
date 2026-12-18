import { describe, expect, it, vi } from 'vitest';
import { applySessionMentions, collectSessionRefIds, sessionReferenceToken, translateSessionReferences } from '../../../src/features/session/session-reference.ts';
import type { SessionReferencesLike } from '../../../src/features/host-port.ts';

const SID = 'session-abcdef12-3456-7890-abcd-ef1234567890';
const MENTION = '@[目标会话](dsh-session:eyJpZCI6IngifQ)';

describe('sessionReferenceToken — 通用表达只有一处', () => {
  it('渲染成 @session:#短id 并留一个尾随空格', () => {
    expect(sessionReferenceToken(SID)).toBe('@session:#abcdef12 ');
  });
});

describe('collectSessionRefIds — 只认 @session:#<id>', () => {
  it('短 id 与完整 id 都取出，重复只留一次', () => {
    expect(collectSessionRefIds(`看 @session:#abcdef12 和 @session:#${SID}，再看 @session:#abcdef12`))
      .toEqual(['abcdef12', SID]);
  });

  it('中文紧邻也算边界，前面是字母数字则不认', () => {
    expect(collectSessionRefIds('对比@session:#abcdef12的内容')).toEqual(['abcdef12']);
    expect(collectSessionRefIds('a@session:#abcdef12')).toEqual([]);
    expect(collectSessionRefIds('@session:#abcdef12@')).toEqual(['abcdef12']);
  });

  it('只认 session 命名空间与其他写法', () => {
    expect(collectSessionRefIds('@session:abcdef12')).toEqual([]);
    expect(collectSessionRefIds('@file:C:/a.txt')).toEqual([]);
    expect(collectSessionRefIds('没有引用')).toEqual([]);
  });
});

describe('applySessionMentions — 解析到的换掉，解析不到的保持原样', () => {
  const map = new Map([[SID, MENTION], ['abcdef12', MENTION]]);

  it('短 id 与完整 id 都换成 mention', () => {
    expect(applySessionMentions(`@session:#abcdef12 和 @session:#${SID}`, map))
      .toBe(`${MENTION} 和 ${MENTION}`);
  });

  it('找不到的引用原样保留，不拦消息', () => {
    expect(applySessionMentions('问 @session:#deadbeef 一下', map))
      .toBe('问 @session:#deadbeef 一下');
  });

  it('引用块里的同样改写', () => {
    const text = '[Quoted message begins]\n@session:#abcdef12\n[Quoted message ends]';
    expect(applySessionMentions(text, map)).toContain(MENTION);
  });

  it('空表原样返回', () => {
    expect(applySessionMentions('@session:#abcdef12', new Map())).toBe('@session:#abcdef12');
  });
});

describe('translateSessionReferences — 功能层筛候选并替换', () => {
  it('宿主不支持时原样返回，不调用候选查询', async () => {
    expect(await translateSessionReferences('看 @session:#abcdef12', undefined, SID)).toBe('看 @session:#abcdef12');

    const candidates = vi.fn(async () => []);
    const refs: SessionReferencesLike = { candidates };
    expect(await translateSessionReferences('普通消息', refs, SID)).toBe('普通消息');
    expect(candidates).not.toHaveBeenCalled();
  });

  it('只收这次引用的会话，短 id 与完整 id 都能换成宿主 mention', async () => {
    const refs: SessionReferencesLike = {
      candidates: vi.fn(async () => [
        { sessionId: SID, mention: MENTION },
        { sessionId: 'session-99999999-3456-7890-abcd-ef1234567890', mention: '@[别的](dsh-session:eyJpZCI6IngifQ)' },
      ]),
    };

    expect(await translateSessionReferences(`看 @session:#abcdef12 和 @session:#${SID}，别动 @session:#99999999`, refs, SID))
      .toBe(`看 ${MENTION} 和 ${MENTION}，别动 @[别的](dsh-session:eyJpZCI6IngifQ)`);
    expect(refs.candidates).toHaveBeenCalledWith(SID);
  });
});
