/**
 * /get 命令：按扩展名发送文件与前置检查
 *
 * 用真实临时目录（不碰真实 ~/.dsh），根目录由 process.cwd() 决定。
 * 发送成败、排队、重试与告知归 OutboundPort；命令只负责「路径能不能发」与把路径交给端口。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConfigSchema, type QQTermConfig } from '../../../src/config.ts';
import type { Logger } from '../../../src/types.ts';
import { getCommand } from '../../../src/features/commands/get.ts';
import type { CommandContext } from '../../../src/features/commands/types.ts';
import type { SessionManager } from '../../../src/features/session/index.ts';
import { createShellPort } from '../../../src/shell/local-shell.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

let root = '';
let outside = '';
let sessionDir = '';
let cwdSpy: ReturnType<typeof vi.spyOn>;

/** 命令的根目录就是宿主进程当前目录（与会话无关） */
function makeConfig(): QQTermConfig {
  return ConfigSchema({
    appId: 'app',
    appSecret: 'secret',
    access: { owner: 'user1' },
  } as QQTermConfig);
}

function makeCtx(raw: string): CommandContext {
  return { name: 'get', raw, text: raw, senderId: 'user1' };
}

function makeSend() {
  return {
    file: vi.fn((): void => {}),
  };
}
type Send = ReturnType<typeof makeSend>;

async function run(
  raw: string,
  send: Send = makeSend(),
  manager?: SessionManager,
): Promise<string | undefined> {
  const command = getCommand({
    shell: createShellPort(makeConfig()),
    sendFile: send.file,
    logger,
    ...(manager === undefined ? {} : { manager }),
  } as Parameters<typeof getCommand>[0]);
  return (await command.handler(makeCtx(raw))) as string | undefined;
}

function sessionManager(directory: string | undefined, resolved = true): SessionManager {
  return {
    resolveSessionTarget: vi.fn(async (raw: string) => resolved
      ? { ok: true as const, target: { sessionId: 'session-04de1556-abcd', title: '修登录' } }
      : { ok: false as const, error: `没有匹配的会话: ${raw}` }),
    directoryForSession: vi.fn(async () => directory),
  } as unknown as SessionManager;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qqterm-get-'));
  outside = mkdtempSync(join(tmpdir(), 'qqterm-get-out-'));
  sessionDir = mkdtempSync(join(tmpdir(), 'qqterm-get-session-'));
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root);
  writeFileSync(join(root, 'photo.png'), 'png');
  writeFileSync(join(root, 'notes.md'), 'md');
  writeFileSync(join(sessionDir, 'inside.txt'), 'x');
  mkdirSync(join(root, 'docs'));
});

afterEach(() => {
  cwdSpy.mockRestore();
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  rmSync(sessionDir, { recursive: true, force: true });
});

describe('/get', () => {
  it('把解析后的路径交给发送端口', async () => {
    const send = makeSend();
    const text = await run('photo.png', send);
    expect(text).toBeUndefined();
    expect((send.file as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual([
      join(root, 'photo.png'),
    ]);
  });

  it('缺少参数时给用法', async () => {
    const text = await run('');
    expect(text).toContain('⚠️ 缺少文件路径');
    expect(text).toContain('/help get');
  });

  it('根目录之外的绝对路径也照常发送', async () => {
    const send = makeSend();
    const file = join(outside, 'secret.txt');
    writeFileSync(file, 'x');
    const text = await run(file, send);
    expect(text).toBeUndefined();
    expect((send.file as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(file);
  });

  it('文件不存在与目录分别提示', async () => {
    expect(await run('missing.txt')).toContain('⚠️ 文件不存在');
    expect(await run('docs')).toContain('⚠️ 不是文件');
  });

  it('文件交给端口后命令不再追加一条', async () => {
    const send = makeSend();
    const text = await run('notes.md', send);
    expect(text).toBeUndefined();
    expect((send.file as ReturnType<typeof vi.fn>).mock.results.length).toBe(1);
  });

  it('文件名带空格也能发', async () => {
    writeFileSync(join(root, 'my notes.md'), 'x');
    const send = makeSend();
    await run('my notes.md', send);
    expect((send.file as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(join(root, 'my notes.md'));
  });

  it('相对路径跟着当前目录走', async () => {
    writeFileSync(join(outside, 'shifted.txt'), 'x');
    cwdSpy.mockReturnValue(outside);
    const send = makeSend();
    await run('shifted.txt', send);
    expect((send.file as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(join(outside, 'shifted.txt'));
  });

  it('发送通道不可用时如实拒绝', async () => {
    const command = getCommand({ shell: createShellPort(makeConfig()), logger });
    expect(await command.handler(makeCtx('notes.md'))).toContain('⚠️ 发送通道不可用');
  });

  it('开头写会话短 id 时按该会话的工作目录解析相对路径', async () => {
    const send = makeSend();
    const manager = sessionManager(sessionDir);
    const text = await run('s:04de1556 inside.txt', send, manager);
    expect(text).toBeUndefined();
    expect((send.file as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual([
      join(sessionDir, 'inside.txt'),
    ]);
    expect(manager.resolveSessionTarget).toHaveBeenCalledWith('s:04de1556');
  });

  it('会话目标后带引号的路径与绝对路径都照常解析', async () => {
    writeFileSync(join(sessionDir, 'my notes.txt'), 'x');
    const send = makeSend();
    await run('s:04de1556 "my notes.txt"', send, sessionManager(sessionDir));
    expect((send.file as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(join(sessionDir, 'my notes.txt'));

    const other = makeSend();
    writeFileSync(join(outside, 'abs.txt'), 'x');
    await run(`s:04de1556 ${join(outside, 'abs.txt')}`, other, sessionManager(sessionDir));
    expect((other.file as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(join(outside, 'abs.txt'));
  });

  it('以会话目标开头但没给路径时仍提示缺少文件路径', async () => {
    const manager = sessionManager(sessionDir);
    const text = await run('s:04de1556', makeSend(), manager);
    expect(text).toContain('⚠️ 缺少文件路径');
    expect(manager.resolveSessionTarget).not.toHaveBeenCalled();
  });

  it('找不到会话或读不到它的工作目录时如实拒绝，不发文件', async () => {
    const send = makeSend();
    const missing = await run('s:99999999 notes.md', send, sessionManager(sessionDir, false));
    expect(missing).toContain('⚠️ 没有匹配的会话');
    const gone = await run('s:04de1556 notes.md', send, sessionManager(undefined));
    expect(gone).toBe('⚠️ 读不到这个会话的工作目录: 「修登录」 · `s:04de1556`');
    expect(send.file).not.toHaveBeenCalled();
  });
});
