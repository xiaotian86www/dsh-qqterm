/**
 * /plugins 命令单测：列表 / 安装 / 更新 / 热重载 / 用法与占用保护
 */
import { describe, expect, it, vi } from 'vitest';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { ConfigSchema, type QQTermConfig } from '../../src/config.ts';
import type { PluginInstaller } from '../../src/plugins/index.ts';
import type { PluginOpState, PluginUpdateCheck } from '../../src/plugins/state.ts';
import type { BundleInfoLike } from '../../src/plugins/types.ts';
import type { Reloader } from '../../src/reload/index.ts';
import type { BusySession, SessionManager } from '../../src/session/index.ts';
import type { Logger } from '../../src/types.ts';
import { pluginsCommand } from '../../src/commands/plugins.ts';
import { installSendText } from '../../src/shared/send-helper.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const config = ConfigSchema({ appId: 'app', appSecret: 'secret' } as QQTermConfig);

function bundle(over: Partial<BundleInfoLike> & { name: string }): BundleInfoLike {
  return { official: false, installed: true, enabled: true, update: 'registry', removable: true, ...over };
}

function makeCtx(raw: string, bot?: unknown): SlashCommandHandlerContext {
  installSendText(async (content) => {
    const markdown = (bot as { sendMarkdown?: (target: unknown, body: string) => Promise<unknown> } | undefined)
      ?.sendMarkdown;
    if (markdown !== undefined) await markdown({ scope: 'c2c', targetId: 'u1' }, String(content));
  });
  return {
    message: { senderId: 'user1', kind: 'c2c', messageId: 'm1' },
    command: { raw },
    replyTarget: { targetId: 'u1' },
    ...(bot === undefined ? {} : { bot }),
  } as unknown as SlashCommandHandlerContext;
}

interface Harness {
  command: ReturnType<typeof pluginsCommand>;
  announce: ReturnType<typeof vi.fn>;
  run: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  find: ReturnType<typeof vi.fn>;
  reloadAnnounce: ReturnType<typeof vi.fn>;
  reloadRun: ReturnType<typeof vi.fn>;
  busySessions: ReturnType<typeof vi.fn>;
  checkUpdates: ReturnType<typeof vi.fn>;
  order: string[];
  bot: { sendMarkdown: ReturnType<typeof vi.fn> };
}

function harness(options?: {
  running?: PluginOpState;
  bundles?: BundleInfoLike[];
  info?: BundleInfoLike;
  noInstaller?: boolean;
  reloadAvailable?: boolean;
  busy?: BusySession[];
  check?: () => Promise<PluginUpdateCheck>;
}): Harness {
  const order: string[] = [];
  const announce = vi.fn(async () => {
    order.push('announce');
  });
  const run = vi.fn(() => {
    order.push('run');
  });
  const reloadAnnounce = vi.fn(async () => {
    order.push('reload-announce');
  });
  const reloadRun = vi.fn(() => {
    order.push('reload-run');
  });
  const list = vi.fn(async () => options?.bundles ?? [bundle({ name: 'dsh-x', version: '1.0.0' })]);
  const find = vi.fn(async () => options?.info ?? bundle({ name: 'dsh-x', version: '1.0.0' }));
  const pending = vi.fn(() => options?.running);
  const busySessions = vi.fn(() => options?.busy ?? []);
  const checkUpdates = vi.fn(options?.check ?? (async () => ({ checked: 0, versions: {}, failed: [] })));
  const bot = {
    sendMarkdown: vi.fn(async () => {
      order.push('ack');
      return {};
    }),
  };
  const installer = options?.noInstaller === true
    ? undefined
    : {
      list,
      find,
      pending,
      run,
      announce,
      describe: vi.fn(),
      // 列表直接读后台检查的缓存：这里给空结果，渲染不出现版本箭头
      updates: vi.fn(() => undefined),
      checkUpdates,
    } as unknown as PluginInstaller;
  const reloader = {
    available: options?.reloadAvailable ?? true,
    announce: reloadAnnounce,
    run: reloadRun,
    describe: vi.fn(),
  } as unknown as Reloader;
  return {
    command: pluginsCommand({
      manager: { busySessions } as unknown as SessionManager,
      config,
      logger,
      installer,
      reloader,
    }),
    announce,
    run,
    list,
    find,
    reloadAnnounce,
    reloadRun,
    busySessions,
    checkUpdates,
    order,
    bot,
  };
}

describe('/plugins 命令声明', () => {
  it('是插件特有命令，私聊可用', () => {
    const h = harness();
    expect(h.command.name).toBe('plugins');
    expect(h.command.scope).toBe('all');
  });

  it('宿主没有 pluginManager 时明确提示', async () => {
    const h = harness({ noInstaller: true });
    expect(await h.command.handler(makeCtx(''))).toBe('⚠️ 当前 profile 没有插件管理能力');
  });
});

describe('/plugins 列表', () => {
  it('无参时列出第一页', async () => {
    const h = harness();
    const result = await h.command.handler(makeCtx('', h.bot));

    expect(h.list).toHaveBeenCalledTimes(1);
    expect(h.bot.sendMarkdown).toHaveBeenCalledTimes(1);
    const text = h.bot.sendMarkdown.mock.calls[0]?.[1] as string;
    expect(text).toContain('已安装插件（1 个）');
    expect(result).toEqual({ kind: 'noop' });
  });

  it('list 也可以带页码', async () => {
    const h = harness();
    await h.command.handler(makeCtx('list 2', h.bot));
    expect(h.bot.sendMarkdown).toHaveBeenCalledTimes(1);
  });

  it('数字参数当作页码', async () => {
    const h = harness();
    await h.command.handler(makeCtx('3', h.bot));
    expect(h.bot.sendMarkdown).toHaveBeenCalledTimes(1);
  });

  it('读取失败时给出原因，不静默', async () => {
    const h = harness();
    h.list.mockRejectedValueOnce(new Error('boom'));
    expect(await h.command.handler(makeCtx(''))).toBe('❌ 插件操作启动失败: boom');
  });
});

describe('/plugins install', () => {
  it('先补发上一轮，再回执，最后调度安装', async () => {
    const h = harness();
    await h.command.handler(makeCtx('install dsh-x@1.2.0', h.bot));

    expect(h.order).toEqual(['announce', 'ack', 'run']);
    expect(h.announce).toHaveBeenCalled();
    expect(h.run).toHaveBeenCalledWith({
      action: 'install',
      target: 'dsh-x@1.2.0',
      spec: 'dsh-x@1.2.0',
      notify: { targetId: 'u1' },
    });
    expect(h.bot.sendMarkdown.mock.calls[0]?.[1]).toBe('🔄 正在安装 dsh-x@1.2.0…');
  });

  it('--allow-builds 解析成包名数组', async () => {
    const h = harness();
    await h.command.handler(makeCtx('install dsh-x --allow-builds=esbuild,swc', h.bot));

    expect(h.run).toHaveBeenCalledWith(expect.objectContaining({
      approvedBuilds: ['esbuild', 'swc'],
    }));
  });

  it('--allow-builds 拼错时回绝，不能静默丢掉审批', async () => {
    const h = harness();
    const result = await h.command.handler(makeCtx('install dsh-x --allow-build=esbuild', h.bot));

    expect(String(result)).toContain('未知参数');
    expect(h.run).not.toHaveBeenCalled();
  });

  it('--allow-builds 没给包名时回缺值', async () => {
    const h = harness();
    expect(String(await h.command.handler(makeCtx('install dsh-x --allow-builds', h.bot))))
      .toBe('⚠️ --allow-builds 后要跟包名 · 用法: /help plugins');
    expect(String(await h.command.handler(makeCtx('install dsh-x --allow-builds=', h.bot))))
      .toBe('⚠️ --allow-builds 后要跟包名 · 用法: /help plugins');
    expect(h.run).not.toHaveBeenCalled();
  });

  it('缺包名时只给用法，不调度', async () => {
    const h = harness();
    const result = await h.command.handler(makeCtx('install', h.bot));

    expect(String(result)).toContain('缺少包名');
    expect(h.run).not.toHaveBeenCalled();
  });

  it('上一个操作还没结束时拒绝新请求，避免覆盖它的结果', async () => {
    const h = harness({
      running: { startedAt: Date.now(), action: 'install', target: 'dsh-old' },
    });
    const result = await h.command.handler(makeCtx('install dsh-x', h.bot));

    expect(result).toBe('⚠️ 上一个插件操作还没结束: dsh-old');
    expect(h.run).not.toHaveBeenCalled();
    expect(h.bot.sendMarkdown).not.toHaveBeenCalled();
  });
});

describe('/plugins update', () => {
  it('本地安装的包不发请求', async () => {
    const h = harness({ info: bundle({ name: 'dsh-x', update: undefined }) });
    expect(await h.command.handler(makeCtx('update dsh-x', h.bot))).toBe('⚠️ 本地安装，不能自动更新');
    expect(h.run).not.toHaveBeenCalled();
  });

  it('没装过时提示找不到', async () => {
    const h = harness({ info: bundle({ name: 'dsh-x', installed: false }) });
    expect(await h.command.handler(makeCtx('update dsh-nope', h.bot))).toBe('⚠️ 没有这个插件: dsh-nope');
  });

  it('带版本时回执写清目标版本', async () => {
    const h = harness();
    await h.command.handler(makeCtx('update dsh-x 1.1.0', h.bot));

    expect(h.bot.sendMarkdown.mock.calls[0]?.[1]).toBe('🔄 正在更新 dsh-x → 1.1.0…');
    expect(h.run).toHaveBeenCalledWith({
      action: 'update',
      target: 'dsh-x',
      version: '1.1.0',
      notify: { targetId: 'u1' },
    });
  });

  it('不带版本时由 registry 决定', async () => {
    const h = harness();
    await h.command.handler(makeCtx('update dsh-x', h.bot));

    expect(h.bot.sendMarkdown.mock.calls[0]?.[1]).toBe('🔄 正在更新 dsh-x…');
  });
});

describe('/plugins enable / disable', () => {
  it('启用时先补发上一轮，再回执，最后调度，方向写进 action', async () => {
    const h = harness({ info: bundle({ name: 'dsh-x', enabled: false }) });
    const result = await h.command.handler(makeCtx('enable dsh-x', h.bot));

    expect(h.order).toEqual(['announce', 'ack', 'run']);
    expect(h.bot.sendMarkdown.mock.calls[0]?.[1]).toBe('🔄 正在启用 dsh-x…');
    expect(h.run).toHaveBeenCalledWith({
      action: 'enable',
      target: 'dsh-x',
      notify: { targetId: 'u1' },
    });
    expect(result).toEqual({ kind: 'noop' });
  });

  it('停用时方向相反', async () => {
    const h = harness({ info: bundle({ name: 'dsh-x', enabled: true }) });
    await h.command.handler(makeCtx('disable dsh-x', h.bot));

    expect(h.bot.sendMarkdown.mock.calls[0]?.[1]).toBe('🔄 正在停用 dsh-x…');
    expect(h.run).toHaveBeenCalledWith({
      action: 'disable',
      target: 'dsh-x',
      notify: { targetId: 'u1' },
    });
  });

  it('已经处于目标态时幂等返回，不占用操作位', async () => {
    const h1 = harness({ info: bundle({ name: 'dsh-x', enabled: true }) });
    expect(await h1.command.handler(makeCtx('enable dsh-x', h1.bot))).toBe('✅ 已启用 dsh-x');
    expect(h1.run).not.toHaveBeenCalled();
    expect(h1.announce).not.toHaveBeenCalled();

    const h2 = harness({ info: bundle({ name: 'dsh-x', enabled: false }) });
    expect(await h2.command.handler(makeCtx('disable dsh-x', h2.bot))).toBe('✅ 已停用 dsh-x');
    expect(h2.run).not.toHaveBeenCalled();
  });

  it('缺包、多包、未安装都按现有文案回绝', async () => {
    const h = harness({ info: bundle({ name: 'dsh-x', installed: false }) });
    expect(String(await h.command.handler(makeCtx('enable', h.bot)))).toContain('缺少包名');
    expect(String(await h.command.handler(makeCtx('enable dsh-x extra', h.bot)))).toContain('未知参数');
    expect(await h.command.handler(makeCtx('disable dsh-nope', h.bot))).toBe('⚠️ 没有这个插件: dsh-nope');
    expect(h.run).not.toHaveBeenCalled();
  });

  it('上一个操作还没结束时拒绝新请求', async () => {
    const h = harness({
      info: bundle({ name: 'dsh-x', enabled: false }),
      running: { startedAt: Date.now(), action: 'install', target: 'dsh-old' },
    });
    expect(await h.command.handler(makeCtx('enable dsh-x', h.bot))).toBe('⚠️ 上一个插件操作还没结束: dsh-old');
    expect(h.run).not.toHaveBeenCalled();
    expect(h.bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('没有 pluginManager 时明确提示', async () => {
    const h = harness({ noInstaller: true });
    expect(await h.command.handler(makeCtx('enable dsh-x'))).toBe('⚠️ 当前 profile 没有插件管理能力');
  });
});

describe('/plugins check', () => {
  it('查完直接回可更新数量与列表入口', async () => {
    const h = harness({ check: async () => ({ checked: 2, versions: { 'dsh-a': '1.1.0' }, failed: [] }) });
    const result = await h.command.handler(makeCtx('check', h.bot));

    expect(h.checkUpdates).toHaveBeenCalledTimes(1);
    // 链接必须走 markdown 发送：SDK 会把 handler 返回值当纯文本发，标签就成了裸文本
    expect(h.bot.sendMarkdown.mock.calls[0]?.[1]).toBe(
      '✅ 已检查 2 个插件，1 个可更新\n<qqbot-cmd-input text="/plugins" show="查看列表"/>',
    );
    expect(result).toEqual({ kind: 'noop' });
  });

  it('没有可自动更新的插件时也走 markdown 发送', async () => {
    const h = harness();
    expect(await h.command.handler(makeCtx('check', h.bot))).toEqual({ kind: 'noop' });
    expect(h.bot.sendMarkdown.mock.calls[0]?.[1]).toBe('✅ 没有可自动更新的插件');
  });

  it('查询失败时标警告并给重试入口', async () => {
    const h = harness({ check: async () => ({ checked: 2, versions: {}, failed: ['dsh-a'] }) });
    expect(await h.command.handler(makeCtx('check', h.bot))).toEqual({ kind: 'noop' });
    expect(h.bot.sendMarkdown.mock.calls[0]?.[1]).toBe(
      '⚠️ 已检查 2 个插件，1 个查询失败\n<qqbot-cmd-input text="/plugins check" show="重试"/>',
    );
  });

  it('多给参数时回未知参数，不查 registry', async () => {
    const h = harness();
    expect(await h.command.handler(makeCtx('check now'))).toBe('⚠️ 未知参数: now · 用法: /help plugins');
    expect(h.checkUpdates).not.toHaveBeenCalled();
  });

  it('没有 pluginManager 时不冒充「没有可更新」', async () => {
    const h = harness({ noInstaller: true });
    expect(await h.command.handler(makeCtx('check'))).toBe('⚠️ 当前 profile 没有插件管理能力');
  });

  it('检查抛错时给出原因，不复用「插件操作启动失败」', async () => {
    const h = harness({
      check: async () => {
        throw new Error('network down');
      },
    });
    expect(await h.command.handler(makeCtx('check'))).toBe('❌ 检查插件更新失败: network down');
  });
});

describe('/plugins reload', () => {
  it('先补发上一轮，再回执，最后调度重载', async () => {
    const h = harness();
    const result = await h.command.handler(makeCtx('reload', h.bot));

    expect(h.order).toEqual(['reload-announce', 'ack', 'reload-run']);
    expect(h.reloadAnnounce).toHaveBeenCalled();
    expect(h.reloadRun).toHaveBeenCalledWith({ targetId: 'u1' });
    expect(h.bot.sendMarkdown.mock.calls[0]?.[1]).toBe('🔄 正在应用插件变更…');
    expect(result).toEqual({ kind: 'noop' });
  });

  it('没有 replyTarget 时不带投递目标', async () => {
    const h = harness();
    const ctx = { ...makeCtx('reload', h.bot), replyTarget: undefined } as unknown as SlashCommandHandlerContext;
    await h.command.handler(ctx);
    expect(h.reloadRun).toHaveBeenCalledWith(undefined);
  });

  it('profile 未启用热重载时按未知子命令处理，不补发也不调度', async () => {
    const h = harness({ reloadAvailable: false });
    const result = await h.command.handler(makeCtx('reload', h.bot));

    expect(result).toBe('⚠️ 不支持的子命令: `reload` · 用法: /help plugins');
    expect(h.reloadAnnounce).not.toHaveBeenCalled();
    expect(h.reloadRun).not.toHaveBeenCalled();
  });

  it('没有 pluginManager 也能重载', async () => {
    const h = harness({ noInstaller: true });
    await h.command.handler(makeCtx('reload', h.bot));
    expect(h.reloadRun).toHaveBeenCalledTimes(1);
  });

  it('有会话正在生成时默认不执行，回执给强制执行入口', async () => {
    const h = harness({ busy: [{ sessionId: 'session-a', running: true, liveJobs: 0 }] });
    const result = await h.command.handler(makeCtx('reload', h.bot));

    expect(h.order).toEqual(['ack']);
    expect(h.reloadAnnounce).not.toHaveBeenCalled();
    expect(h.reloadRun).not.toHaveBeenCalled();
    expect(h.bot.sendMarkdown.mock.calls[0]?.[1]).toBe(
      '⚠️ 现在不能重载: 1 个会话正在生成\n\n<qqbot-cmd-input text="/plugins reload --force" show="强制执行"/>',
    );
    expect(result).toEqual({ kind: 'noop' });
  });

  it('只剩后台任务的会话也算在跑，回执分项说明', async () => {
    const h = harness({
      busy: [
        { sessionId: 'session-a', running: true, liveJobs: 2 },
        { sessionId: 'session-b', running: false, liveJobs: 1 },
      ],
    });
    await h.command.handler(makeCtx('reload', h.bot));

    expect(h.reloadRun).not.toHaveBeenCalled();
    expect(h.bot.sendMarkdown.mock.calls[0]?.[1]).toContain(
      '⚠️ 现在不能重载: 1 个会话正在生成，1 个会话有后台任务在跑',
    );
  });

  it('--force / -f 跳过会话检查，照常重载', async () => {
    const busy = [{ sessionId: 'session-a', running: true, liveJobs: 0 }];
    for (const raw of ['reload --force', 'reload -f']) {
      const h = harness({ busy });
      const result = await h.command.handler(makeCtx(raw, h.bot));

      expect(h.order).toEqual(['reload-announce', 'ack', 'reload-run']);
      expect(h.busySessions).not.toHaveBeenCalled();
      expect(result).toEqual({ kind: 'noop' });
    }
  });
});

describe('/plugins 用法', () => {
  it('不认识的子命令给出用法', async () => {
    const h = harness();
    const result = await h.command.handler(makeCtx('remove dsh-x', h.bot));
    expect(result).toBe('⚠️ 不支持的子命令: `remove` · 用法: /help plugins');
  });

  it('用法页列出 check，只在有 hmr 时列 reload', () => {
    expect(harness().command.usage).toContain('/plugins check');
    expect(harness().command.usage).toContain('/plugins reload [--force]');
    expect(harness({ reloadAvailable: false }).command.usage).not.toContain('/plugins reload');
  });
});
