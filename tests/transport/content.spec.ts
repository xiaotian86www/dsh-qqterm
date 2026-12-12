/**
 * 内容层：一段话 + 容量 → 通道能接收的消息，纯函数、无 IO。
 *
 * 这里只看「成形后是什么」，不关心怎么发、失败怎么办——那是 delivery 的事；
 * 署名属于呈现（端口），也不在这里。
 */
import { describe, expect, it } from 'vitest';
import { renderPrompt, renderText } from '../../src/transport/content.ts';

describe('renderText', () => {
  it('空正文不出片', () => {
    expect(renderText('', 20)).toEqual([]);
  });

  it('按上限切分，每片都不超限', () => {
    const body = ['第一段内容比较长一些', '第二段内容比较长一些', '第三段内容比较长一些'].join('\n');
    const frames = renderText(body, 20);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.every(frame => frame.markdown.length <= 20)).toBe(true);
    expect(frames.every(frame => frame.keyboard === undefined)).toBe(true);
  });

  it('超限行内标签在切分前退成可复制原文', () => {
    const tag = '<qqbot-cmd-input text="/get ' + 'a'.repeat(120) + '" show="文件"/>';
    const frames = renderText('下载 ' + tag, 4000);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.markdown).not.toContain('qqbot-cmd-input');
    expect(frames[0]?.markdown).toContain('`/get ');
  });
});

describe('renderPrompt', () => {
  const keyboard = { content: { rows: [] } } as never;

  it('一次交互不切分，键盘原样带在唯一一条上', () => {
    const body = 'a'.repeat(200);
    const frames = renderPrompt(body, 20, keyboard);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.markdown).toBe(body);
    expect(frames[0]?.keyboard).toBe(keyboard);
  });

  it('超限标签同样在发出前规整', () => {
    const tag = '<qqbot-cmd-input text="/get ' + 'a'.repeat(120) + '" show="文件"/>';
    const frames = renderPrompt('下载 ' + tag, 4000, keyboard);
    expect(frames[0]?.markdown).not.toContain('qqbot-cmd-input');
  });
});
