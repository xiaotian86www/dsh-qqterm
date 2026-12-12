/**
 * /get 命令：按扩展名发送文件与前置检查
 *
 * 用真实临时目录（不碰真实 ~/.dsh），根目录由 process.cwd() 决定，bot 只记录调用。
 * 发送成败、排队与告知归 Send 端口；命令只负责「路径能不能发」与把文件交给端口。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { ConfigSchema, type QQTermConfig } from '../../src/config.ts';
import type { Logger } from '../../src/types.ts';
import { getCommand } from '../../src/commands/get.ts';
import type { CommandDeps } from '../../src/commands/types.ts';
import type { Content, SendResult } from '../../src/transport/send.ts';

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

function makeBot() {
  return {
    sendImage: vi.fn(async () => ({ upload: { file_uuid: 'u1' } })),
    sendVideo: vi.fn(async () => ({ upload: { file_uuid: 'u2' } })),
    sendVoice: vi.fn(async () => ({ upload: { file_uuid: 'u3' } })),
    sendFile: vi.fn(async () => ({ upload: { file_uuid: 'u4' } })),
  };
}

function makeCtx(raw: string): SlashCommandHandlerContext {
  return {
    message: { senderId: 'user1', kind: 'c2c', messageId: 'm1' },
    command: { raw },
    replyTarget: { scope: 'c2c', targetId: 'user1' },
  } as unknown as SlashCommandHandlerContext;
}

/** 发送端口替身：媒体内容当场执行，结局按平台是否抛错折算；真实分类与重试在 send.spec 覆盖 */
function makeSend(): NonNullable<CommandDeps['send']> {
  return vi.fn(async (_origin, content: Content): Promise<SendResult> => {
    if (content.kind === 'media' || content.kind === 'action') {
      try {
        await content.run();
        return { accepted: true, sent: true };
      } catch {
        return { accepted: false, reason: 'blocked' };
      }
    }
    return { accepted: true, sent: true };
  });
}

async function run(
  bot: ReturnType<typeof makeBot>,
  raw: string,
  send: NonNullable<CommandDeps['send']> = makeSend(),
): Promise<string | { kind: 'noop' }> {
  const command = getCommand({
    config: makeConfig(),
    bot: bot as never,
    logger,
    send,
  });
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
  it('图片按图片通道发送', async () => {
    const bot = makeBot();
    const text = await run(bot, 'photo.png');
    expect(text).toEqual({ kind: 'noop' });
    expect(bot.sendImage).toHaveBeenCalledWith(
      { scope: 'c2c', targetId: 'user1' },
      { localPath: join(root, 'photo.png') },
    );
    expect(bot.sendFile).not.toHaveBeenCalled();
  });

  it('其它扩展名走通用文件通道', async () => {
    const bot = makeBot();
    await run(bot, join(root, 'notes.md'));
    expect(bot.sendFile).toHaveBeenCalledWith(
      { scope: 'c2c', targetId: 'user1' },
      { localPath: join(root, 'notes.md') },
      { fileName: 'notes.md' },
    );
  });

  it('缺少参数时给用法', async () => {
    const text = await run(makeBot(), '');
    expect(text).toContain('⚠️ 缺少文件路径');
    expect(text).toContain('/help get');
  });

  it('根目录之外的绝对路径也照常发送', async () => {
    const bot = makeBot();
    const file = join(outside, 'secret.txt');
    writeFileSync(file, 'x');
    const text = await run(bot, file);
    expect(text).toEqual({ kind: 'noop' });
    expect(bot.sendFile).toHaveBeenCalledTimes(1);
  });

  it('文件不存在与目录分别提示', async () => {
    expect(await run(makeBot(), 'missing.txt')).toContain('⚠️ 文件不存在');
    expect(await run(makeBot(), 'docs')).toContain('⚠️ 不是文件');
  });

  it('交给端口的内容是媒体，名字就是文件名', async () => {
    const send = makeSend();
    await run(makeBot(), 'notes.md', send);
    const call = (send as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call?.[0]).toBeUndefined(); // 命令没有会话归属
    expect(call?.[1]).toMatchObject({ kind: 'media', name: 'notes.md' });
  });

  it('发送失败由端口告知，命令不再追加一条', async () => {
    const bot = makeBot();
    bot.sendFile.mockRejectedValueOnce(new Error('upload denied'));
    const send = makeSend();
    const text = await run(bot, 'notes.md', send);
    expect(text).toEqual({ kind: 'noop' });
    expect((send as ReturnType<typeof vi.fn>).mock.results.length).toBe(1);
  });

  it('声明后文件被删：如实说文件不存在', async () => {
    const send: NonNullable<CommandDeps['send']> = vi.fn(async (_origin, content: Content) => {
      // 声明到送达之间文件被删：媒体发送前的 stat 判 missing，命令据此回「不存在」
      rmSync(join(root, 'notes.md'));
      if (content.kind === 'media') await content.run();
      return { accepted: true, sent: true } as const;
    });
    const text = await run(makeBot(), 'notes.md', send);
    expect(text).toContain('⚠️ 文件不存在');
  });

  it('文件名带空格也能发', async () => {
    writeFileSync(join(root, 'my notes.md'), 'x');
    const bot = makeBot();
    await run(bot, 'my notes.md');
    expect(bot.sendFile).toHaveBeenCalledWith(
      expect.anything(),
      { localPath: join(root, 'my notes.md') },
      { fileName: 'my notes.md' },
    );
  });

  it('用注入的 replyTarget 投递', async () => {
    const bot = makeBot();
    await run(bot, basename(join(root, 'photo.png')));
    expect(bot.sendImage.mock.calls[0]?.[0]).toEqual({ scope: 'c2c', targetId: 'user1' });
  });

  it('相对路径跟着当前目录走', async () => {
    writeFileSync(join(outside, 'shifted.txt'), 'x');
    cwdSpy.mockReturnValue(outside);
    const bot = makeBot();
    await run(bot, 'shifted.txt');
    expect(bot.sendFile).toHaveBeenCalledWith(
      expect.anything(),
      { localPath: join(outside, 'shifted.txt') },
      { fileName: 'shifted.txt' },
    );
  });
});
