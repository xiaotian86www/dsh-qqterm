/**
 * 本地文件链接改写：`[文件](路径)` → `<qqbot-cmd-input text="/get 绝对路径" .../>`
 *
 * 用真实临时文件判定「存在且是普通文件」，不碰真实工作区。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionLinkRewriter, diffCommandFor, getCommandFor, rewriteLocalFileLinks } from '../../src/features/file-links.ts';

let root = '';
let outside = '';
let file = '';
let dir = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qqterm-links-'));
  outside = mkdtempSync(join(tmpdir(), 'qqterm-links-outside-'));
  file = join(root, 'report.txt');
  dir = join(root, 'sub');
  writeFileSync(file, 'x');
  mkdirSync(dir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

/** 期望的按钮：路径原样进 text，show 是链接文字 */
function button(path: string, show: string): string {
  return `<qqbot-cmd-input text="/get ${path}" show="${show}"/>`;
}

describe('rewriteLocalFileLinks', () => {
  it('绝对路径改成 /get 命令', () => {
    const text = `报告在 [report.txt](${file})`;
    expect(rewriteLocalFileLinks(text, root)).toBe(`报告在 ${button(file, 'report.txt')}`);
  });

  it.runIf(process.platform === 'win32')('Windows 盘符前多出的分隔符仍按盘符路径改写', () => {
    const drivePath = file.replace(/\\/g, '/');
    expect(rewriteLocalFileLinks(`[report.txt](</${drivePath}>)`, root))
      .toBe(button(drivePath, 'report.txt'));
  });

  it('相对路径按会话工作目录解析', () => {
    expect(rewriteLocalFileLinks('[report.txt](report.txt)', root)).toBe(button(file, 'report.txt'));
  });

  it('没有链接文字时用文件名', () => {
    expect(rewriteLocalFileLinks(`[](report.txt)`, root)).toBe(button(file, 'report.txt'));
  });

  it('带行号锚点的链接保持原样', () => {
    const text = ['[report.txt](report.txt#L3)', '[report.txt](report.txt#L3-L5)'].join('\n');
    expect(rewriteLocalFileLinks(text, root)).toBe(text);
  });

  it('markdown 图片语法不改写（图片走图片链路）', () => {
    const text = `![报告](${file})`;
    expect(rewriteLocalFileLinks(text, root)).toBe(text);
  });

  it('非行号片段仍按路径改写', () => {
    expect(rewriteLocalFileLinks('[report.txt](report.txt#usage)', root)).toBe(button(file, 'report.txt'));
  });

  it('外链、目录、不存在的文件保持原样', () => {
    const text = [
      '[文档](https://example.com/a?b=1)',
      '[目录](sub)',
      '[旧文件](missing.txt)',
    ].join('\n');
    expect(rewriteLocalFileLinks(text, root)).toBe(text);
  });

  it('代码块与行内代码里的链接不改写', () => {
    const text = [
      '```md',
      `[report.txt](${file})`,
      '```',
      `示例：\`[report.txt](${file})\` 与 [真链接](${file})`,
    ].join('\n');
    expect(rewriteLocalFileLinks(text, root)).toBe(
      [
        '```md',
        `[report.txt](${file})`,
        '```',
        `示例：\`[report.txt](${file})\` 与 ${button(file, '真链接')}`,
      ].join('\n'),
    );
  });

  it('工作目录未知时只改写绝对路径', () => {
    expect(rewriteLocalFileLinks('[report.txt](report.txt)', undefined)).toBe('[report.txt](report.txt)');
    expect(rewriteLocalFileLinks(`[report.txt](${file})`, undefined)).toBe(button(file, 'report.txt'));
  });

  it('链接文字里的 markdown 字符被净化', () => {
    expect(rewriteLocalFileLinks(`[**报告 _v2_**](${file})`, root)).toBe(button(file, '报告 v2'));
  });

  it('给了会话 id 时改用 s:短id 加相对路径', () => {
    const sessionId = 'session-04de1556-abcd';
    expect(rewriteLocalFileLinks('[report.txt](report.txt)', root, sessionId))
      .toBe(button('s:04de1556 report.txt', 'report.txt'));
  });

  it('有会话时即使会话形式更长也用 s:短id 加相对路径', () => {
    const sessionId = 'session-04de1556-abcd';
    const absolute = 'C:/a/report.txt';
    const plain = `/get ${absolute}`;
    const scoped = '/get s:04de1556 report.txt';
    expect(scoped.length).toBeGreaterThan(plain.length);
    expect(getCommandFor(absolute, 'C:/a', sessionId)).toBe(scoped);
  });

  it('会话内嵌套文件与带空格文件名都用相对路径，保持可点击命令', () => {
    const nested = join(dir, 'notes v2.txt');
    writeFileSync(nested, 'x');
    const sessionId = 'session-04de1556-abcd';
    expect(rewriteLocalFileLinks(`[notes](<${nested}>)`, root, sessionId))
      .toBe(button(`s:04de1556 ${join('sub', 'notes v2.txt')}`, 'notes'));
  });

  it('工作目录未知或会话 id 太短时仍用绝对路径', () => {
    expect(rewriteLocalFileLinks(`[report.txt](${file})`, undefined, 'session-04de1556-abcd'))
      .toBe(button(file, 'report.txt'));
    expect(rewriteLocalFileLinks('[report.txt](report.txt)', root, 'abc'))
      .toBe(button(file, 'report.txt'));
  });

  it('路径无法安全相对化时用不带会话的绝对路径', () => {
    const quoted = join(root, "'report.txt");
    writeFileSync(quoted, 'x');
    const sessionId = 'session-04de1556-abcd';
    expect(rewriteLocalFileLinks(`[report.txt](<${quoted}>)`, root, sessionId))
      .toBe(button(quoted, 'report.txt'));
  });

  it('文件在会话目录外时不带会话，直接用绝对路径', () => {
    const external = join(outside, 'report.txt');
    writeFileSync(external, 'x');
    const sessionId = 'session-04de1556-abcd';
    expect(rewriteLocalFileLinks(`[report.txt](<${external}>)`, root, sessionId))
      .toBe(button(external, 'report.txt'));
    expect(getCommandFor(external, root, sessionId)).toBe(`/get ${external}`);
    expect(getCommandFor(join(root, '..', 'elsewhere.txt'), root, sessionId))
      .toBe(`/get ${join(root, '..', 'elsewhere.txt')}`);
  });
});

describe('createSessionLinkRewriter', () => {
  it('按消息所属会话的工作目录改写，未获取会话或无会话时原样返回', () => {
    const sessionId = 'session-04de1556-abcd';
    const dirs = new Map<string, string>([[sessionId, root]]);
    const rewrite = createSessionLinkRewriter({
      findBySessionId: (id) => (dirs.has(id) ? { agent: id } : undefined),
      directoryForAgent: (agent) => dirs.get(agent),
    });
    expect(rewrite(sessionId, '[report.txt](report.txt)'))
      .toBe(button('s:04de1556 report.txt', 'report.txt'));
    expect(rewrite('session-deadbeef-abcd', '[report.txt](report.txt)'))
      .toBe('[report.txt](report.txt)');
    expect(rewrite(undefined, '[report.txt](report.txt)'))
      .toBe('[report.txt](report.txt)');
  });
});

describe('diffCommandFor', () => {
  it('指定会话时用 s:短id 加相对路径，无会话或缺目录、短 id 太短时保留绝对路径', () => {
    const sessionId = 'session-04de1556-abcd';
    const absolute = join(root, 'report.txt');
    expect(diffCommandFor(absolute, root, sessionId)).toBe('/diff s:04de1556 report.txt');
    expect(diffCommandFor(absolute, undefined, sessionId)).toBe(`/diff ${absolute}`);
    expect(diffCommandFor(absolute, root, undefined)).toBe(`/diff ${absolute}`);
    expect(diffCommandFor(absolute, root, 'abc')).toBe(`/diff ${absolute}`);
  });

  it('路径无法安全相对化时用不带会话的绝对路径', () => {
    const sessionId = 'session-04de1556-abcd';
    const absolute = join(root, '"quoted".txt');
    expect(diffCommandFor(absolute, root, sessionId)).toBe(`/diff ${absolute}`);
  });

  it('路径在会话目录外时不带会话', () => {
    const sessionId = 'session-04de1556-abcd';
    const external = join(outside, 'report.txt');
    expect(diffCommandFor(external, root, sessionId)).toBe(`/diff ${external}`);
  });
});
