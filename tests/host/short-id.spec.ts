import { describe, it, expect } from 'vitest';
import {
  SHORT_ID_LENGTH,
  SHORT_ID_MIN_LENGTH,
  extractShortIdReferences,
  formatShortId,
  mintShortId,
  replaceShortIdReferences,
  resolveShortId,
  shortIdCandidate,
  shortIdHasPrefix,
  shortIdKey,
  shortIdPrefix,
} from '../../src/host/short-id.ts';

describe('short-id', () => {
  it('三个领域的短 id 前缀固定', () => {
    expect(shortIdPrefix('session')).toBe('s:');
    expect(shortIdPrefix('workspace')).toBe('w:');
    expect(shortIdPrefix('schedule')).toBe('t:');
    expect(SHORT_ID_LENGTH).toBe(8);
    expect(SHORT_ID_MIN_LENGTH).toBe(4);
  });

  it('生成的短 id 固定为前缀加 8 位小写十六进制且不重复', () => {
    for (const area of ['session', 'workspace', 'schedule'] as const) {
      const ids = new Set(Array.from({ length: 200 }, () => mintShortId(area)));
      expect(ids.size).toBe(200);
      for (const id of ids) {
        expect(id).toMatch(new RegExp(`^${shortIdPrefix(area)}[0-9a-f]{${SHORT_ID_LENGTH}}$`));
      }
    }
  });

  it('格式化只取领域 token 前 8 位，匹配键去掉可选领域前缀', () => {
    expect(formatShortId('session', 'ABCDEF123456')).toBe('s:abcdef12');
    expect(formatShortId('workspace', 'wxyz98765')).toBe('w:wxyz9876');
    expect(shortIdKey('schedule', ' T:ABCD1234 ')).toBe('abcd1234');
    expect(shortIdKey('session', 's:ABCD')).toBe('abcd');
    expect(shortIdHasPrefix('workspace', ' W:abcd')).toBe(true);
    expect(shortIdHasPrefix('schedule', 'abcd')).toBe(false);
  });

  it('按完整短 id、前缀或去掉领域前缀的输入解析到唯一候选', () => {
    const entries = ['s:abcdef12', 's:abce9999'];
    expect(resolveShortId('session', entries, 's:abcdef12')).toEqual({ ok: true, id: 's:abcdef12' });
    expect(resolveShortId('session', entries, 'ABCDEF12')).toEqual({ ok: true, id: 's:abcdef12' });
    expect(resolveShortId('session', entries, 's:abc')).toEqual({ ok: false, reason: 'too-short', input: 's:abc' });
    expect(resolveShortId('session', entries, 'abc')).toEqual({ ok: false, reason: 'too-short', input: 'abc' });
    expect(resolveShortId('session', entries, 'abc')).toEqual(resolveShortId('session', entries, 'abc'));
  });

  it('会话纯数字输入按序号拒绝，空输入单列原因', () => {
    const entries = ['s:abcdef12'];
    expect(resolveShortId('session', entries, '  ')).toEqual({ ok: false, reason: 'empty', input: '' });
    expect(resolveShortId('session', entries, '12')).toEqual({ ok: false, reason: 'numeric', input: '12' });
  });

  it('前缀匹配多个候选时报歧义，并返回全部匹配', () => {
    const entries = ['s:abcdef12', 's:abcd9999', 's:ffffffff'];
    expect(resolveShortId('session', entries, 'abcd')).toMatchObject({ ok: false, reason: 'ambiguous', count: 2 });
    expect(resolveShortId('session', entries, 'abcde')).toEqual({ ok: true, id: 's:abcdef12' });
    expect(resolveShortId('session', entries, 'dddd')).toEqual({ ok: false, reason: 'not-found', input: 'dddd' });
  });

  it('完整短 id 重复时即使长度足够也报歧义', () => {
    const entries = ['s:abcdef12', 's:abcdef12'];
    expect(resolveShortId('session', entries, 's:abcdef12')).toMatchObject({
      ok: false,
      reason: 'ambiguous',
      matches: ['s:abcdef12', 's:abcdef12'],
    });
  });

  it('工作区输入必须带领域前缀', () => {
    const entries = ['w:abcdef12'];
    expect(resolveShortId('workspace', entries, 'abcdef12')).toEqual({ ok: false, reason: 'not-found', input: 'abcdef12' });
    expect(resolveShortId('workspace', entries, 'w:abcd')).toEqual({ ok: true, id: 'w:abcdef12' });
  });

  it('从用户输入生成新目标候选时只接受达到最小长度的部分', () => {
    expect(shortIdCandidate('session', 's:ABCD')).toBe('s:abcd');
    expect(shortIdCandidate('session', 'abc')).toBeUndefined();
    expect(shortIdCandidate('schedule', 't:123')).toBeUndefined();
  });

  it('从正文提取 @短 id 引用并去重，中文紧邻也算边界', () => {
    expect(extractShortIdReferences('session', '看 @s:abcdef12，再看 @s:abcdef12')).toEqual(['s:abcdef12']);
    expect(extractShortIdReferences('session', '对比@s:abcdef12的内容')).toEqual(['s:abcdef12']);
    expect(extractShortIdReferences('session', 'a@s:abcdef12')).toEqual([]);
    expect(extractShortIdReferences('session', '@s:abcdef12@')).toEqual(['s:abcdef12']);
    expect(extractShortIdReferences('session', '@s:abc')).toEqual([]);
    expect(extractShortIdReferences('session', '@session:s:abcdef12')).toEqual([]);
  });

  it('按补充的映射替换正文引用，找不到的原样保留', () => {
    const map = new Map([['s:abcdef12', 'MENTION']]);
    expect(replaceShortIdReferences('session', '@s:abcdef12 和 @s:deadbeef', (id) => map.get(id)))
      .toBe('MENTION 和 @s:deadbeef');
  });
});
