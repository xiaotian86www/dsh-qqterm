import { describe, expect, it } from 'vitest';
import { fitInlineTags, longestInlineTag } from '../../src/transport/chunker.ts';
import { splitForLimit } from '../../src/transport/markdown-chunk.ts';
import { decorateSessionMessage } from '../../src/features/session-source.ts';

describe('splitForLimit（带署名头尾的整条消息）', () => {
  const id = 'session-04de1556-8c54-4b78-93e1-5714e079fca6';
  const body = Array.from({ length: 30 }, (_, i) => `第 ${i} 行：内容内容内容内容`).join('\n');

  it('装饰后的整条消息：首片带来源头、末片带尾部行、中间片不重复', () => {
    const chunks = splitForLimit(decorateSessionMessage(body, id, '修登录'), 260);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]!.startsWith('> `s:04de1556` · 修登录')).toBe(true);
    const tailStart = chunks.findIndex(
      (chunk, index) => index > 0 && chunk.includes('<qqbot-cmd-input text="/to s:'),
    );
    expect(tailStart).toBeGreaterThan(0);
    expect(chunks.slice(tailStart).join('\n')).toContain('show="停止"');
    for (const chunk of chunks.slice(1, tailStart)) {
      expect(chunk).not.toContain('s:04de1556');
    }
  });

  it('切完拼回原文，一个字都不丢', () => {
    const text = decorateSessionMessage(body, id, '修登录', true);

    // 只验切分本身无损
    expect(splitForLimit(text, 700).join('\n')).toBe(text);
  });

  it('每片都不超过上限（带归档入口时也一样）', () => {
    for (const limit of [260, 460]) {
      for (const archivable of [false, true]) {
        const chunks = splitForLimit(decorateSessionMessage(body, id, '修登录', archivable), limit);
        for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(limit);
      }
    }
  });

  it('正文接近上限时，署名头与尾行跟着正文走，不各占一片', () => {
    const lines = Array.from({ length: 12 }, () => 'y'.repeat(20)).join('\n');
    const text = decorateSessionMessage(lines, id, '修登录', true);
    const chunks = splitForLimit(text, 270);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]!.startsWith('> `s:04de1556` · 修登录')).toBe(true);
    // 头片必须带着正文一起走，不能只剩署名头
    expect(chunks[0]!).toContain('yyyyyyyyyyyyyyyyy');
    expect(chunks[chunks.length - 1]!).toContain('show="归档"');
    expect(chunks.join('').replace(/\s+/g, '')).toBe(text.replace(/\s+/g, ''));
  });
});

describe('longestInlineTag', () => {
  it('最长行内标签按整条标签计', () => {
    const tag = '<qqbot-cmd-input text="/get 报告.md" show="报告.md"/>';
    expect(longestInlineTag(`前文${tag}后文`)).toBe(tag.length);
    expect(longestInlineTag('没有标签')).toBe(0);
  });
});

describe('fitInlineTags', () => {
  it('合规标签原样保留', () => {
    const tag = '<qqbot-cmd-input text="/stop" show="停止"/>';
    expect(fitInlineTags(`正文 ${tag}`)).toBe(`正文 ${tag}`);
  });

  it('text 超过平台属性上限：退成可复制的命令原文', () => {
    const out = fitInlineTags(`下载 <qqbot-cmd-input text="/get ${'a'.repeat(120)}" show="文件"/>`);
    expect(out).not.toContain('qqbot-cmd-input');
    expect(out).toBe(`下载 \`/get ${'a'.repeat(120)}\``);
  });

  it('属性里的实体还原成原文，用户能照着重新输入', () => {
    const command = `/ls "${'x'.repeat(120)}"`;
    const attr = command.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    expect(fitInlineTags(`见 <qqbot-cmd-input text="${attr}" show="目录"/>`)).toBe(`见 \`${command}\``);
  });

  it('降级成纯文本时还原属性里的 %24 与 %25', () => {
    const long = `/sessions pin $id ${'x'.repeat(100)} 100%`;
    const tag = `<qqbot-cmd-input text="/sessions pin %24id ${'x'.repeat(100)} 100%25" show="置顶"/>`;
    expect(fitInlineTags(`看 ${tag}`)).toBe(`看 \`${long}\``);
  });

  it('缺 text 的标签直接去掉，句子其余部分不动', () => {
    expect(fitInlineTags('前<qqbot-cmd-input show="文件"/>后')).toBe('前后');
  });

  it('show 超过上限也退成纯文本', () => {
    expect(fitInlineTags(`<qqbot-cmd-input text="/get x" show="${'p'.repeat(120)}"/>`)).toBe('`/get x`');
  });

  it('正好 100 字符的 text 算合规', () => {
    const tag = `<qqbot-cmd-input text="${'a'.repeat(100)}" show="文件"/>`;
    expect(fitInlineTags(tag)).toBe(tag);
  });

  it('没有标签的正文原样返回', () => {
    expect(fitInlineTags('普通正文 < 与 > 都不是标签')).toBe('普通正文 < 与 > 都不是标签');
  });

  it('标签本身长过一片的上限：切分前退成命令原文', () => {
    expect(fitInlineTags('看 <qqbot-cmd-input text="/get 报告.md" show="报告.md"/>', 60)).toBe('看 `/get 报告.md`');
  });

  it('没有收尾的残片退成纯文本，不留给发送端补救', () => {
    expect(fitInlineTags('看 <qqbot-cmd-input text="/get 报告')).toBe('看 qqbot-cmd-input text="/get 报告');
    expect(fitInlineTags('完整 <qqbot-cmd-input text="/get a" show="a"/>')).toBe('完整 <qqbot-cmd-input text="/get a" show="a"/>');
  });
});
