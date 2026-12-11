import { describe, expect, it } from 'vitest';
import { defuseDanglingTag, longestInlineTag, splitForLimit } from '../../src/transport/chunker.ts';
import { decorateSessionMessage } from '../../src/transport/session-source.ts';

describe('splitForLimit', () => {
  const id = 'session-04de1556-8c54-4b78-93e1-5714e079fca6';
  const body = Array.from({ length: 30 }, (_, i) => `第 ${i} 行：内容内容内容内容`).join('\n');

  it('装饰后的整条消息：首片带来源头、末片带尾部行、中间片不重复', () => {
    const chunks = splitForLimit(decorateSessionMessage(body, id, '修登录'), 260);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]!.startsWith('> `#04de1556` · 修登录')).toBe(true);
    const last = chunks[chunks.length - 1]!;
    expect(last).toContain('show="切换"');
    for (const chunk of chunks.slice(1, -1)) {
      expect(chunk).not.toContain('#04de1556');
    }
  });

  it('切完拼回原文，一个字都不丢', () => {
    const text = decorateSessionMessage(body, id, '修登录', true);

    // 尾部行带 5 个入口约 345 字符，260 装不下整行；这里只验切分本身无损
    expect(splitForLimit(text, 460).join('\n')).toBe(text);
  });

  it('每片都不超过上限（带归档入口时也一样）', () => {
    for (const limit of [260, 460]) {
      for (const archivable of [false, true]) {
        const chunks = splitForLimit(decorateSessionMessage(body, id, '修登录', archivable), limit);
        for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(limit);
      }
    }
  });

  it('放得下的代码块整块留在同一片', () => {
    const text = ['前文', '\`\`\`ts', 'const a = 1;', 'const b = 2;', '\`\`\`', '后文'].join('\n');
    const chunks = splitForLimit(text, 40);

    expect(chunks.length).toBe(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(40);
      expect((chunk.match(/^\`\`\`/gm) ?? []).length % 2).toBe(0);
    }
  });

  it('超长代码块拆开后每片围栏成对', () => {
    const text = ['\`\`\`ts', ...Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`), '\`\`\`'].join('\n');
    const chunks = splitForLimit(text, 200);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(200);
      expect((chunk.match(/^\`\`\`/gm) ?? []).length % 2).toBe(0);
    }
  });

  it('超长表格拆开后每片都带表头与分隔行', () => {
    const text = ['| 列一 | 列二 |', '| --- | --- |', ...Array.from({ length: 30 }, (_, i) => `| 第 ${i} 行 | 内容${i} |`)].join('\n');
    const chunks = splitForLimit(text, 160);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(160);
      expect(chunk.split('\n')[0]).toBe('| 列一 | 列二 |');
      expect(chunk.split('\n')[1]).toBe('| --- | --- |');
    }
  });

  it('单行超长时按字符硬切，不切断行内标签', () => {
    const tag = '<qqbot-cmd-input text="/get 报告.md" show="报告.md"/>';
    const text = `${'a'.repeat(180)}${tag}${'b'.repeat(120)}`;
    const chunks = splitForLimit(text, 200);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(200);
      expect((chunk.match(/</g) ?? []).length).toBe((chunk.match(/>/g) ?? []).length);
    }
  });

  it('标签从片首开始时整条留在同一片，上限比标签还短也不切', () => {
    const tag = '<qqbot-cmd-input text="/get D:\\thirdparty\\dsh-qqbot\\.agents\\worktrees\\dsh-4c90913f-ce8f\\tests\\session\\session-manager.spec.ts" show="tests/session/session-manag…"/>';
    const text = `${tag}：submitPrompt 三种 placement、sendTo queued/steered、settings 缺失回退、`;
    const chunks = splitForLimit(text, 113);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]).toBe(tag);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) {
      expect((chunk.match(/<qqbot-cmd-input/g) ?? []).length).toBe((chunk.match(/\/>/g) ?? []).length);
    }
  });

  it('减半重切时切点不短于最长标签', () => {
    const tag = '<qqbot-cmd-input text="/get 报告.md" show="报告.md"/>';
    expect(longestInlineTag(`前文${tag}后文`)).toBe(tag.length);
    expect(longestInlineTag('没有标签')).toBe(0);
  });

  it('以普通尖括号开头的长行照旧按字符硬切', () => {
    const text = `<注意：这一行不是指令标签${'a'.repeat(300)}`;
    const chunks = splitForLimit(text, 100);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(100);
  });

  it('片数定下后把各片长度摊平，不留下一条短尾巴', () => {
    const chunks = splitForLimit('a'.repeat(4100), 4000);

    expect(chunks.length).toBe(2);
    expect(chunks[0]!.length).toBe(2050);
    expect(chunks[1]!.length).toBe(2050);
  });

  it('多片时长短也摊平，每片都接近平均长度', () => {
    const text = Array.from({ length: 900 }, (_, i) => `第 ${i} 行--------`).join('\n');
    const chunks = splitForLimit(text, 4000);

    expect(chunks.length).toBe(4);
    const sizes = chunks.map((chunk) => chunk.length);
    expect(Math.min(...sizes)).toBeGreaterThan(2500);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(4000);
  });

  it('半截标签降级成纯文本，内容一个字不丢', () => {
    const text = '看这个 <qqbot-cmd-input text="/get 报告.md" show="报告.md"/> 和 <qqbot-cmd-input text="/get 半截';
    expect(defuseDanglingTag(text)).toBe('看这个 <qqbot-cmd-input text="/get 报告.md" show="报告.md"/> 和 qqbot-cmd-input text="/get 半截');
    expect(defuseDanglingTag('完整 <qqbot-cmd-input text="/get a" show="a"/>')).toBe('完整 <qqbot-cmd-input text="/get a" show="a"/>');
  });
});
