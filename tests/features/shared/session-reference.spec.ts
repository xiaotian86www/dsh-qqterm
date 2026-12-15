import { describe, expect, it } from 'vitest';
import {
  applySessionMentions,
  collectSessionRefIds,
  sessionReferenceToken,
} from '../../../src/features/shared/session-reference.ts';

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