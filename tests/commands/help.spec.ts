/**
 * /help 命令：索引与用法页
 *
 * 索引按指令目录分组，只列命令名与短语；`/help <命令>` 原样发出命令自带的
 * usage，并在标题下标出别名。
 */
import { describe, expect, it, vi } from 'vitest';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { ConfigSchema, type QQTermConfig } from '../../src/config.ts';
import type { CommandDeps, SlashCommand } from '../../src/commands/types.ts';
import { helpCommand } from '../../src/commands/help.ts';
import { installSendText } from '../../src/shared/send-helper.ts';

const config = ConfigSchema({
  appId: 'app',
  appSecret: 'secret',
  access: { owner: 'user1' },
} as QQTermConfig);

function fake(over: Partial<SlashCommand> & { name: string }): SlashCommand {
  return { scope: 'all', handler: async () => '', ...over } as unknown as SlashCommand;
}

const COMMANDS: SlashCommand[] = [
  fake({
    name: 'get',
    description: '发送本地文件',
    usage: '### 📖 /get 用法\n\n`/get <路径>` 发送文件',
  }),
  fake({
    name: ['reasoning', 'think'],
    description: '查看或切换思考强度',
    usage: '### 📖 /reasoning 用法\n\n`/reasoning <档位>` 切换思考强度',
  }),
  fake({ name: 'status', description: '查看会话状态' }),
  fake({ name: 'stop', description: '中止生成与后台任务', hidden: true }),
  fake({ name: 'model', description: '查看或切换模型' }),
];

/** 捕获 sendMarkdown 发出的内容 */
function makeCtx(raw: string, sent: string[]): SlashCommandHandlerContext {
  installSendText(async (content) => {
    sent.push(String(content));
  });
  return {
    message: { senderId: 'user1', kind: 'c2c', messageId: 'm1' },
    command: { raw },
    replyTarget: { scope: 'c2c', targetId: 'user1' },
    bot: {
      sendMarkdown: vi.fn(async (_target: unknown, content: string) => {
        sent.push(String(content));
      }),
    },
  } as unknown as SlashCommandHandlerContext;
}

async function run(raw: string, commands: readonly SlashCommand[] = COMMANDS): Promise<string> {
  const command = helpCommand({ config } as CommandDeps, () => commands);
  const sent: string[] = [];
  const result = await command.handler(makeCtx(raw, sent));
  return typeof result === 'string' ? result : sent.join('');
}

describe('/help 索引', () => {
  it('按目录分组，一行一条，点击填入用法命令', async () => {
    const text = await run('');

    expect(text).toBe([
      '### 🤖 指令（5 个）',
      '',
      '**会话**',
      '· <qqbot-cmd-input text="/help status" show="/status"/> 查看会话状态',
      '',
      '**生成控制**',
      '· <qqbot-cmd-input text="/help stop" show="/stop"/> 中止生成与后台任务',
      '',
      '**模型与权限**',
      '· <qqbot-cmd-input text="/help model" show="/model"/> 查看或切换模型',
      '· <qqbot-cmd-input text="/help reasoning" show="/reasoning"/> 查看或切换思考强度（别名 `/think`）',
      '',
      '**文件与执行**',
      '· <qqbot-cmd-input text="/help get" show="/get"/> 发送本地文件',
    ].join('\n'));
    expect(text).not.toContain('dsh-qqterm v');
  });

  it('隐藏标记不影响索引', async () => {
    expect(await run('')).toContain('show="/stop"');
  });
});

describe('/help <命令>', () => {
  it('原样渲染命令自带的用法页', async () => {
    const text = await run('get');

    expect(text).toBe('### 📖 /get 用法\n\n`/get <路径>` 发送文件');
  });

  it('别名与主名等价，并在标题下标出别名', async () => {
    const text = await run('think');

    expect(text).toContain('### 📖 /reasoning 用法');
    expect(text).toContain('**别名**: `/think`');
  });

  it('不带参数的指令给一行签名', async () => {
    expect(await run('status')).toBe('### 📖 /status 用法\n\n`/status` 查看会话状态');
  });

  it('查不到时与未知指令守卫共用回执', async () => {
    expect(await run('nope')).toBe('⚠️ 没有 `/nope` 这个指令。\n全部指令见 `/help`。');
  });

  it('拼错时给相近指令', async () => {
    const text = await run('reasning');

    expect(text).toContain('没有 `/reasning` 这个指令');
    expect(text).toContain('你想用的是不是');
  });

  it('多写一个词按参数错误回绝', async () => {
    expect(await run('get status')).toBe('⚠️ 只能看一个指令 · 用法: /help <命令>');
  });

  it('能力不可用的命令既不列出也不能查到用法', async () => {
    const commands = [...COMMANDS, fake({
      name: 'steer',
      description: '插话排队消息',
      available: () => false,
    })];

    expect(await run('', commands)).not.toContain('/steer');
    expect(await run('steer', commands)).toContain('没有 `/steer` 这个指令');
  });
});
