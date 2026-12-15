import { describe, expect, it } from 'vitest';
import { chunkMarkdownText, closeOpenFence, splitForLimit } from '../../../src/features/shared/markdown-chunk.ts';

describe('chunkMarkdownText', () => {
  it('不超过上限时原样返回一片', () => {
    expect(chunkMarkdownText('正文', 100)).toEqual(['正文']);
  });

  it('放得下的代码块整块留在同一片', () => {
    const text = ['前文', '```ts', 'const a = 1;', 'const b = 2;', '```', '后文'].join('\n');
    const chunks = splitForLimit(text, 40);

    expect(chunks.length).toBe(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(40);
      expect((chunk.match(/^```/gm) ?? []).length % 2).toBe(0);
    }
  });

  it('超长代码块拆开后每片围栏成对', () => {
    const text = ['```ts', ...Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`), '```'].join('\n');
    const chunks = splitForLimit(text, 200);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(200);
      expect((chunk.match(/^```/gm) ?? []).length % 2).toBe(0);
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
});

describe('splitForLimit', () => {
  it('单行超长时按字符硬切，不切断尖括号片段', () => {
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

  it('片段从片首开始时整条留在同一片，上限比片段还短也不切', () => {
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

  it('一行长正文按句末切，不把整段正文当原子块', () => {
    const sentences = Array.from({ length: 12 }, (_, i) => `第${i}句说了一件事。`).join('');
    const chunks = splitForLimit(sentences, 60);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(60);
      expect(chunk.endsWith('。')).toBe(true);
    }
    expect(chunks.join('')).toBe(sentences);
  });

  it('代码块里以标签开头的长行不被切开', () => {
    const tag = '<qqbot-cmd-input text="/get 报告.md" show="报告.md"/>';
    const text = '```\n' + tag + 'x'.repeat(200) + '\n```';

    for (const limit of [120, 200, 4500]) {
      const chunks = splitForLimit(text, limit);
      const joined = chunks.join('');
      expect((joined.match(/<qqbot-cmd-input/g) ?? []).length).toBe((joined.match(/\/>/g) ?? []).length);
      for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(limit);
    }
  });

  it('围栏骨架比上限还长时不抛错，剩余内容按正文切', () => {
    const text = '```js\n' + 'x'.repeat(50) + '\n```';

    for (const limit of [2, 4, 8]) {
      const chunks = splitForLimit(text, limit);

      // 硬切会重排换行，只保证字符不丢、每片不超限
      expect(chunks.join('').replaceAll('\n', '')).toBe(text.replaceAll('\n', ''));
      for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(limit);
    }
  });
});

describe('closeOpenFence', () => {
  it('已闭合的文本原样返回', () => {
    const text = ['```ts', 'const a = 1;', '```', '', '后文'].join('\n');
    expect(closeOpenFence(text)).toBe(text);
  });

  it('补上未闭合的反引号围栏', () => {
    const text = ['```ts', 'const a = 1;'].join('\n');
    expect(closeOpenFence(text)).toBe(`${text}\n\`\`\``);
  });

  it('波浪线围栏用同字符收尾', () => {
    const text = ['~~~js', 'const a = 1;'].join('\n');
    expect(closeOpenFence(text)).toBe(`${text}\n~~~`);
  });

  it('四反引号外层按同样长度收尾', () => {
    const closed = ['````md', '```ts', '````'].join('\n');
    const open = ['````md', '```ts'].join('\n');
    expect(closeOpenFence(closed)).toBe(closed);
    expect(closeOpenFence(open)).toBe(`${open}\n\`\`\`\``);
  });

  it('错位嵌套的汇报文本封口后，拼接的入口落在围栏外', () => {
    const text = [
      '单文件 `/diff app.ts`：',
      '',
      '```',
      '📝 1 个文件有改动',
      'M app.ts  完整文件',
      '',
      '```diff',
      '…',
      '```',
      '```',
      '',
      '多文件清单：',
      '',
      '```',
      '📝 4 个文件有改动',
      'D gone.ts',
      '```',
      '',
      '- `A` 新增',
    ].join('\n');
    const balanced = closeOpenFence(text);

    expect(balanced).toBe(`${text}\n\`\`\``);
    // 封口后再追加入口行：整段仍没有未闭合围栏（幂等）
    const withFooter = `${balanced}\n\n<qqbot-cmd-input text="/diff #s" show="差异"/>`;
    expect(closeOpenFence(withFooter)).toBe(withFooter);
  });
});
