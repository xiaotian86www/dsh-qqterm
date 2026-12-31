import { describe, expect, it } from 'vitest';
import { closeOpenFence } from '../../../src/features/text/markdown-fence.ts';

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
    const withFooter = `${balanced}\n\n<qqbot-cmd-input text="/diff s:04de1556" show="差异"/>`;
    expect(closeOpenFence(withFooter)).toBe(withFooter);
  });
});
