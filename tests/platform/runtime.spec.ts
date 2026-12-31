/**
 * 平台连接根：wire 注入，启动停止生命周期，以及连接就绪后的内部同步。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QQTermConfig } from '../../src/config.ts';
import type { Logger } from '../../src/types.ts';

const mocks = vi.hoisted(() => {
  const events: string[] = [];
  let bot: FakeBot | undefined;
  class FakeBot {
    readonly handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    readonly api = {};
    readonly options: Record<string, unknown>;
    readonly on = vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
      return this;
    });
    readonly start = vi.fn();
    readonly acknowledgeInteraction = vi.fn(async () => undefined);
    constructor(options: Record<string, unknown>) {
      this.options = options;
      bot = this;
    }
    emit(event: string, ...args: unknown[]): void {
      for (const handler of this.handlers.get(event) ?? []) handler(...args);
    }
  }
  const stopCleanup = vi.fn(() => { events.push('cleanup'); });
  const supervisor = {
    run: vi.fn(),
    markConnected: vi.fn(),
    stop: vi.fn(async () => { events.push('supervisor-stop'); }),
  };
  const replyStoreDispose = vi.fn(() => { events.push('reply-dispose'); });
  const gatewayFlush = vi.fn(() => { events.push('gateway-flush'); });
  class FakeReplyStore {
    readonly recordEvent = vi.fn();
    readonly dispose = replyStoreDispose;
  }
  const sendImage = vi.fn(async () => undefined);
  class FakeOutboundImages {
    readonly send = sendImage;
  }
  const chat = { classify: vi.fn(), isOwner: vi.fn(() => true) };
  const mediaSend = vi.fn(async () => ({ outcome: 'sent' as const }));
  const syncCommandPanels = vi.fn(async () => { events.push('panels'); return []; });
  const syncCommandMenu = vi.fn(async () => { events.push('menu'); return { count: 1 }; });
  const inbound = vi.fn(async () => undefined);
  return {
    events,
    get bot() { return bot; },
    FakeBot,
    stopCleanup,
    supervisor,
    replyStoreDispose,
    gatewayFlush,
    FakeReplyStore,
    sendImage,
    FakeOutboundImages,
    chat,
    mediaSend,
    syncCommandPanels,
    syncCommandMenu,
    inbound,
    createMediaSender: vi.fn(() => ({ send: mediaSend })),
    setupMiddlewares: vi.fn(),
    createGatewaySession: vi.fn(() => ({ persistence: {}, flush: gatewayFlush })),
    createGatewaySupervisor: vi.fn(() => supervisor),
    startMediaCleanup: vi.fn(() => stopCleanup),
    createReplyAwareBot: vi.fn(),
    createPlatformPort: vi.fn(() => chat),
  };
});

vi.mock('@tencent-connect/qqbot-nodejs', () => ({ QQBot: mocks.FakeBot }));
vi.mock('../../src/platform/send-media.ts', () => ({ createMediaSender: mocks.createMediaSender }));
vi.mock('../../src/platform/reply-store.ts', () => ({ ReplyStore: mocks.FakeReplyStore }));
vi.mock('../../src/platform/reply-bot.ts', () => ({ createReplyAwareBot: mocks.createReplyAwareBot }));
vi.mock('../../src/platform/platform-port.ts', () => ({ createPlatformPort: mocks.createPlatformPort }));
vi.mock('../../src/platform/outbound-images.ts', () => ({ OutboundImages: mocks.FakeOutboundImages }));
vi.mock('../../src/platform/middleware-setup.ts', () => ({ setupMiddlewares: mocks.setupMiddlewares }));
vi.mock('../../src/platform/gateway-session.ts', () => ({ createGatewaySession: mocks.createGatewaySession }));
vi.mock('../../src/platform/inbound-adapter.ts', () => ({ toInboundMessage: (ctx: unknown) => ctx }));
vi.mock('../../src/platform/command-panel.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/platform/command-panel.ts')>();
  return { ...actual, syncCommandPanels: mocks.syncCommandPanels, formatPanelSummary: () => '面板已同步' };
});
vi.mock('../../src/platform/command-menu.ts', () => ({ syncCommandMenu: mocks.syncCommandMenu }));
vi.mock('../../src/platform/user-agent.ts', () => ({ buildUserAgent: () => 'test-agent' }));
vi.mock('../../src/platform/supervisor.ts', () => ({ createGatewaySupervisor: mocks.createGatewaySupervisor }));
vi.mock('../../src/platform/media-cleaner.ts', () => ({ startMediaCleanup: mocks.startMediaCleanup }));

import { createPlatformConnection, type PlatformHandlers } from '../../src/platform/runtime.ts';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const CONFIG = {
  appId: 'app-1',
  appSecret: 'secret-1',
  debug: false,
  access: { owner: 'owner-1' },
  panel: { enabled: true, commands: ['help'] },
  menu: { autoSync: true },
  media: { ttlHours: 24 },
} as unknown as QQTermConfig;
const PATHS = { gatewayDir: '/profile/gateway', mediaRoot: '/profile/media' };

function makeHandlers(overrides: Partial<PlatformHandlers> = {}): PlatformHandlers {
  return {
    inbound: mocks.inbound,
    button: vi.fn(() => true),
    visibleCommands: vi.fn(() => [{ name: '/help', description: '帮助', handler: () => '' }]),
    ...overrides,
  } as PlatformHandlers;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  mocks.chat.isOwner.mockReturnValue(true);
},);

describe('平台连接根', () => {
  it('wire 注入持久化并返回平台端口；wire 之后才能启动和停止', async () => {
    const connection = createPlatformConnection(CONFIG, logger, PATHS);
    const handlers = makeHandlers();
    expect(() => connection.start()).toThrow('平台连接尚未 wire');
    expect(() => connection.stop()).toThrow('平台连接尚未 wire');

    const ports = connection.wire({ replyPersistence: {} as never }, handlers);
    expect(mocks.createReplyAwareBot).toHaveBeenCalledTimes(1);
    expect(mocks.setupMiddlewares).toHaveBeenCalledWith(expect.objectContaining({
      mediaRoot: PATHS.mediaRoot,
      config: CONFIG,
    }));
    expect(mocks.bot?.options).toMatchObject({ appId: 'app-1', sessionPersistence: {} });
    expect(ports.chat).toBe(mocks.chat);
    expect(await ports.sendFile('/tmp/a.txt')).toBe('sent');
    expect(mocks.mediaSend).toHaveBeenCalledWith('/tmp/a.txt');
    const bytes = new Uint8Array([1]);
    await ports.sendImage(bytes);
    expect(mocks.sendImage).toHaveBeenCalledWith(bytes);
    expect(() => connection.wire({ replyPersistence: {} as never }, handlers)).toThrow('平台连接已 wire');

    expect(mocks.createGatewaySupervisor).toHaveBeenCalledTimes(1);
    connection.start();
    expect(mocks.startMediaCleanup).toHaveBeenCalledWith(PATHS.mediaRoot, 24, logger);
    expect(mocks.supervisor.run).toHaveBeenCalledTimes(1);
    connection.start();
    expect(mocks.startMediaCleanup).toHaveBeenCalledTimes(1);
    expect(mocks.supervisor.run).toHaveBeenCalledTimes(2);

    await connection.stop();
    expect(mocks.events).toEqual(['cleanup', 'supervisor-stop', 'gateway-flush', 'reply-dispose']);
    await connection.stop();
    expect(mocks.gatewayFlush).toHaveBeenCalledTimes(1);
    expect(mocks.replyStoreDispose).toHaveBeenCalledTimes(1);
  });

  it('连接就绪或恢复后只在平台内部同步面板和菜单', () => {
    const connection = createPlatformConnection(CONFIG, logger, PATHS);
    const handlers = makeHandlers({
      visibleCommands: vi.fn(() => [{ name: '/help', description: '帮助', handler: () => '' }]),
    });
    connection.wire({ replyPersistence: {} as never }, handlers);

    mocks.bot?.emit('ready');
    expect(mocks.supervisor.markConnected).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith('Bot ready appId=app-1');
    expect(mocks.events).toEqual(['panels', 'menu']);
    const catalog = mocks.syncCommandPanels.mock.calls[0]?.[1] as { visible(): unknown[] };
    expect(catalog.visible().map((command) => (command as { name: string }).name)).toEqual(['/help']);
    expect(handlers.visibleCommands).toHaveBeenCalled();

    mocks.events.length = 0;
    mocks.bot?.emit('resumed');
    expect(mocks.supervisor.markConnected).toHaveBeenCalledTimes(2);
    expect(logger.info).toHaveBeenCalledWith('Bot resumed appId=app-1');
    expect(mocks.events).toEqual(['panels', 'menu']);
    expect(mocks.syncCommandPanels).toHaveBeenCalledTimes(2);
    expect(mocks.syncCommandMenu).toHaveBeenCalledTimes(2);
  });

  it('入站与按钮点击由平台根交给注入的端口，按钮仍按 owner 校验', async () => {
    const button = vi.fn(() => true);
    const handlers = makeHandlers({ button });
    const connection = createPlatformConnection(CONFIG, logger, PATHS);
    connection.wire({ replyPersistence: {} as never }, handlers);

    const message = { text: 'hi' };
    mocks.bot?.emit('message', message);
    expect(mocks.inbound).toHaveBeenCalledWith(message);
    const interaction = mocks.bot?.handlers.get('interaction')?.[0] as (...args: unknown[]) => unknown;
    await interaction({}, { id: 'event-1', user_openid: 'owner-1', data: { resolved: { button_data: 'raw-1' } } });
    expect(button).toHaveBeenCalledWith('raw-1', 'owner-1');
    expect(mocks.bot?.acknowledgeInteraction).toHaveBeenCalledWith('event-1', 0);

    mocks.chat.isOwner.mockReturnValue(false);
    button.mockClear();
    await interaction({}, { id: 'event-2', user_openid: 'intruder', data: { resolved: { button_data: 'raw-2' } } });
    expect(button).not.toHaveBeenCalled();
  });
});
