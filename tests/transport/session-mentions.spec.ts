import { describe, expect, it } from 'vitest';
import {
  applySessionMentions,
  collectSessionRefIds,
  sessionMentionMap,
} from '../../src/transport/session-mentions.ts';

const SID = 'session-abcdef12-3456-7890-abcd-ef1234567890';
const OTHER = 'session-12345678-3456-7890-abcd-ef1234567890';
const MENTION = '@[目标会话](dsh-session:eyJpZCI6IngifQ)';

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

describe('sessionMentionMap — 短 id 与完整 id 都进表', () => {
  it('同一会话两种写法都命中，空 mention 跳过', () => {
    const map = sessionMentionMap([
      { sessionId: SID, mention: MENTION },
      { sessionId: OTHER, mention: '' },
    ]);
    expect(map.get(SID)).toBe(MENTION);
    expect(map.get('abcdef12')).toBe(MENTION);
    expect(map.has(OTHER)).toBe(false);
  });
});

describe('applySessionMentions — 解析到的换掉，解析不到的保持原样', () => {
  const map = sessionMentionMap([{ sessionId: SID, mention: MENTION }]);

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
