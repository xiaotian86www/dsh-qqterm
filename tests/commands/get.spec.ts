/**
 * /get 命令：按扩展名发送文件与前置检查
 *
 * 用真实临时目录（不碰真实 ~/.dsh），根目录由 process.cwd() 决定。
 * 发送成败、排队、重试与告知归 Send 端口；命令只负责「路径能不能发」与把路径交给端口。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { ConfigSchema, type QQTermConfig } from '../../src/config.ts';
import type { Logger } from '../../src/types.ts';
import { getCommand } from '../../src/commands/get.ts';
import type { CommandDeps } from '../../src/commands/types.ts';
import type { SendResult } from '../../src/transport/send.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

let root = '';
let outside = '';
let cwdSpy: ReturnType<typeof vi.spyOn>;

/** 命令的根目录就是宿主进程当前目录（与会话无关） */
function makeConfig(): QQTermConfig {
  return ConfigSchema({
    appId: 'app',
    appSecret: 'secret',
    access: { owner: 'user1' },
  } as QQTermConfig);
}

function makeCtx(raw: string): SlashCommandHandlerContext {
  return {
    message: { senderId: 'user1', kind: 'c2c', messageId: 'm1' },
    command: { raw },
    replyTarget: { scope: 'c2c', targetId: 'user1' },
  } as unknown as SlashCommandHandlerContext;
}

function makeSend(result: SendResult = { accepted: true, sent: true }): NonNullable<CommandDeps['send']> {
  return {
    text: vi.fn(async (): Promise<SendResult> => ({ accepted: true, sent: true })),
    file: vi.fn(async (): Promise<SendResult> => result),
  };
}

async function run(
  raw: string,
  send: NonNullable<CommandDeps['send']> = makeSend(),
): Promise<string | { kind: 'noop' }> {
  const command = getCommand({ config: makeConfig(), logger, send });
  return (await command.handler(makeCtx(raw))) as string | { kind: 'noop' };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qqterm-get-'));
  outside = mkdtempSync(join(tmpdir(), 'qqterm-get-out-'));
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root);
  writeFileSync(join(root, 'photo.png'), 'png');
  writeFileSync(join(root, 'notes.md'), 'md');
  mkdirSync(join(root, 'docs'));
});

afterEach(() => {
  cwdSpy.mockRestore();
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('/get', () => {
  it('把解析后的路径交给发送端口', async () => {
    const send = makeSend();
    const text = await run('photo.png', send);
    expect(text).toEqual({ kind: 'noop' });
    expect((send.file as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual([
      undefined,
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
    expect(text).toEqual({ kind: 'noop' });
    expect((send.file as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toBe(file);
  });

  it('文件不存在与目录分别提示', async () => {
    expect(await run('missing.txt')).toContain('⚠️ 文件不存在');
    expect(await run('docs')).toContain('⚠️ 不是文件');
  });

  it('发送失败由端口告知，命令不再追加一条', async () => {
    const send = makeSend({ accepted: false, reason: 'blocked' });
    const text = await run('notes.md', send);
    expect(text).toEqual({ kind: 'noop' });
    expect((send.file as ReturnType<typeof vi.fn>).mock.results.length).toBe(1);
  });

  it('文件名带空格也能发', async () => {
    writeFileSync(join(root, 'my notes.md'), 'x');
    const send = makeSend();
    await run('my notes.md', send);
    expect((send.file as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toBe(join(root, 'my notes.md'));
  });

  it('相对路径跟着当前目录走', async () => {
    writeFileSync(join(outside, 'shifted.txt'), 'x');
    cwdSpy.mockReturnValue(outside);
    const send = makeSend();
    await run('shifted.txt', send);
    expect((send.file as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toBe(join(outside, 'shifted.txt'));
  });

  it('发送通道不可用时如实拒绝', async () => {
    const command = getCommand({ config: makeConfig(), logger });
    expect(await command.handler(makeCtx('notes.md'))).toContain('⚠️ 发送通道不可用');
  });
});
