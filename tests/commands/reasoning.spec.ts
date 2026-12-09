/**
 * /reasoning：思考强度的查看与切换
 *
 * 档位元数据来自宿主的 adapter，读写都交给宿主；这里只验证「视图 → 文案」
 * 「参数 → 调用」。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { ConfigSchema, type QQTermConfig } from '../../src/config.ts';
import type { EffortSettingsView, EffortSwitchOutcome, SessionManager } from '../../src/session/index.ts';
import type { Logger } from '../../src/types.ts';
import { reasoningCommand } from '../../src/commands/reasoning.ts';

const state = vi.hoisted(() => ({ sent: [] as string[] }));

vi.mock('../../src/shared/send-helper.ts', () => ({
  sendMarkdownChunked: async (_ctx: unknown, content: string): Promise<void> => {
    state.sent.push(content);
  },
}));

const config = ConfigSchema({
  appId: 'app',
  appSecret: 'secret',
  access: { owner: 'owner' },
} as QQTermConfig);
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const OPTIONS = [
  { id: 'off', name: 'Off' },
  { id: 'low', name: 'Low' },
  { id: 'high', name: 'High' },
  { id: 'max', name: 'Max' },
];

const DEFAULT_VIEW: EffortSettingsView = {
  hasSession: true,
  options: OPTIONS,
  current: { id: 'high', name: 'High' },
  currentDefaulted: true,
  default: { id: 'high', name: 'High' },
  defaultDefaulted: true,
};

function makeManager(
  options: {
    view?: Partial<EffortSettingsView>;
    outcome?: EffortSwitchOutcome;
    noSession?: boolean;
  } = {},
) {
  const view = { ...DEFAULT_VIEW, hasSession: !options.noSession, ...(options.view ?? {}) };
  return {
    getEffortSettings: vi.fn(async () => view),
    selectEffort: vi.fn(async (
      _scope: unknown,
      _peer: unknown,
      _effort: string | undefined,
      _writeOptions?: { writeDefault?: boolean },
    ) => options.outcome ?? { ok: true, effort: 'high' }),
  } as unknown as SessionManager;
}

function makeCtx(raw = ''): SlashCommandHandlerContext {
  return {
    message: { senderId: 'owner', kind: 'c2c', messageId: 'm1' },
    command: { raw },
  } as unknown as SlashCommandHandlerContext;
}

/** 跑一次命令：查看类走 sendMarkdownChunked，切换类直接返回文本 */
async function run(manager: SessionManager, raw = ''): Promise<string> {
  state.sent.length = 0;
  const command = reasoningCommand({ manager, config, logger });
  const result = await command.handler(makeCtx(raw));
  return typeof result === 'string' ? result : state.sent.at(-1) ?? '';
}

beforeEach(() => {
  state.sent.length = 0;
});

describe('/reasoning 命令声明', () => {
  it('带 think 别名，不限作用域', () => {
    const command = reasoningCommand({ manager: makeManager(), config, logger });
    expect(command.name).toEqual(['reasoning', 'think']);
    expect(command.scope).toBe('all');
    expect(command.authorized).toBeTypeOf('function');
  });
});

describe('/reasoning（查看）', () => {
  it('分别显示当前档位、默认档位与可点击的档位列表', async () => {
    const text = await run(makeManager());
    expect(text).toContain('### 🧠 思考强度');
    expect(text).toContain('**当前**: 高 (high)');
    expect(text).toContain('**默认**: 高 (high)');
    // 四档都给出可点击链接（中文名 + 实际参数名），当前档位行尾标 ✅
    expect(text).toContain('text="/reasoning off" show="/reasoning 关闭 (off)"');
    expect(text).toContain('text="/reasoning low" show="/reasoning 低 (low)"');
    // 默认状态：选中「默认（跟随模型）」，具体档位行不再标 ✅
    expect(text).toContain('text="/reasoning default" show="/reasoning 默认（跟随模型） ✅"');
    expect(text).toContain('text="/reasoning high" show="/reasoning 高 (high)"');
    expect(text).toContain('text="/reasoning max" show="/reasoning 最高 (max)"');
  });

  it('显式设置过时标当前档位，默认档位单独显示', async () => {
    const text = await run(makeManager({
      view: {
        current: { id: 'max', name: 'Max' },
        currentDefaulted: false,
        default: { id: 'high', name: 'High' },
        defaultDefaulted: true,
      },
    }));
    expect(text).toContain('**当前**: 最高 (max)');
    expect(text).toContain('**默认**: 高 (high)');
    expect(text).toContain('text="/reasoning max" show="/reasoning 最高 (max) ✅"');
    expect(text).toContain('text="/reasoning default" show="/reasoning 默认（跟随模型）"');
    expect(text).not.toContain('默认（跟随模型） ✅');
  });

  it('模型不支持思考强度时只报原因', async () => {
    const text = await run(makeManager({ view: { options: undefined } }));
    expect(text).toBe('⚠️ 当前模型不支持思考强度');
  });

  it('没有会话时也照常展示当前档位（核心默认值），写法不变', async () => {
    const text = await run(makeManager({ noSession: true }));
    expect(text).toContain('**当前**: 高 (high)');
    // 核心默认值走的就是「跟随模型」，新建会话会用它
    expect(text).toContain('text="/reasoning default" show="/reasoning 默认（跟随模型） ✅"');
    expect(text).toContain('text="/reasoning high" show="/reasoning 高 (high)"');
  });
});

describe('/reasoning（切换）', () => {
  it('切换目标档位并回显中文名', async () => {
    const manager = makeManager({
      view: { default: { id: 'max', name: 'Max' }, defaultDefaulted: false },
      outcome: { ok: true, effort: 'max' },
    });
    const text = await run(manager, 'max');
    expect(manager.selectEffort).toHaveBeenCalledWith('c2c', 'owner', 'max', { writeDefault: false });
    expect(text).toBe('✅ 思考强度已切换: 最高 (max)');
  });

  it('没有会话时回执用「已设置」', async () => {
    const manager = makeManager({
      noSession: true,
      view: { current: { id: 'high', name: 'High' }, currentDefaulted: true },
      outcome: { ok: true, effort: 'max' },
    });
    const text = await run(manager, 'max');
    expect(text).toContain('✅ 思考强度已设置: 最高 (max)');
  });

  it('只改当前值时给「设为默认」链接', async () => {
    const manager = makeManager({
      outcome: { ok: true, effort: 'max' },
      view: { default: { id: 'high', name: 'High' }, defaultDefaulted: true },
    });
    const text = await run(manager, 'max');
    expect(text).toContain('text="/reasoning max --default" show="设为默认"');
  });

  it('带 --default 时同时写当前与默认值', async () => {
    const manager = makeManager({
      outcome: { ok: true, effort: 'max', defaultChanged: true },
      view: { default: { id: 'max', name: 'Max' }, defaultDefaulted: false },
    });
    const text = await run(manager, 'max --default');
    expect(manager.selectEffort).toHaveBeenCalledWith('c2c', 'owner', 'max', { writeDefault: true });
    expect(text).toBe('✅ 思考强度已切换: 最高 (max)\n✅ 默认思考强度已切换: 最高 (max)');
  });

  it('目标就是当前档位时返回「已是当前」', async () => {
    const manager = makeManager({
      view: { current: { id: 'high', name: 'High' }, currentDefaulted: false },
      outcome: { ok: true, effort: 'high', unchanged: true },
    });
    expect(await run(manager, 'high')).toBe('✅ 已是当前思考强度: 高 (high)');
  });

  it('default 交回模型默认：不传 effort，回显「模型默认」', async () => {
    const manager = makeManager({
      view: { current: { id: 'max', name: 'Max' }, currentDefaulted: false },
      outcome: { ok: true, effort: 'high' },
    });
    const text = await run(manager, 'default');
    expect(manager.selectEffort).toHaveBeenCalledWith('c2c', 'owner', undefined, { writeDefault: false });
    expect(text).toContain('✅ 思考强度已切换: 模型默认');
  });

  it('已经是默认时回「已是当前」', async () => {
    const manager = makeManager({ outcome: { ok: true, effort: 'high', unchanged: true } });
    const text = await run(manager, 'default');
    expect(manager.selectEffort).toHaveBeenCalledWith('c2c', 'owner', undefined, { writeDefault: false });
    expect(text).toBe('✅ 已是当前思考强度: 模型默认');
  });

  it('未知档位只报原因，不列可选值', async () => {
    const text = await run(
      makeManager({ outcome: { ok: false, reason: 'unknown-effort', options: OPTIONS } }),
      'turbo',
    );
    expect(text).toBe('⚠️ 不支持的档位: `turbo`');
  });

  it('模型不支持时只报原因', async () => {
    const text = await run(makeManager({ outcome: { ok: false, reason: 'unsupported' } }), 'high');
    expect(text).toBe('⚠️ 当前模型不支持思考强度');
  });

  it('默认模型不支持该档位时只报原因', async () => {
    const text = await run(makeManager({ outcome: { ok: false, reason: 'default-unsupported' } }), 'max');
    expect(text).toBe('❌ 默认模型不支持思考强度: 最高 (max)');
  });

  it('默认写失败不回滚当前值，只补一行原因', async () => {
    const text = await run(
      makeManager({
        outcome: { ok: true, effort: 'max', defaultChanged: true, defaultError: 'settings 只读' },
        view: { default: { id: 'max', name: 'Max' }, defaultDefaulted: false },
      }),
      'max --default',
    );
    expect(text).toBe([
      '✅ 思考强度已切换: 最高 (max)',
      '✅ 默认思考强度已切换: 最高 (max)',
      '⚠️ 默认思考强度没写成: settings 只读',
    ].join('\n'));
  });
});
