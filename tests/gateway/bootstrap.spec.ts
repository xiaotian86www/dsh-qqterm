import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { QQTermConfig } from '../../src/config.ts';
import type { DshAgentRegistry } from '../../src/features/index.ts';
import type { PlatformHandlers } from '../../src/platform/index.ts';
import { GatewayRoot, bootstrapGateway } from '../../src/gateway/bootstrap.ts';

const mocks = vi.hoisted(() => {
  const platformRuntime = {
    start: vi.fn(),
    stop: vi.fn(() => Promise.resolve()),
    status: vi.fn(),
    syncPanels: vi.fn(),
    syncMenu: vi.fn(),
    dispose: vi.fn(),
  };
  const chat = { classify: vi.fn(), isOwner: vi.fn() };
  const connection = {
    chat,
    defaultTextTtlMs: 4321,
    sendFile: vi.fn(),
    sendImage: vi.fn(),
    wire: vi.fn(),
    attach: vi.fn(),
  };
  const senderPort = { text: vi.fn(), file: vi.fn(), image: vi.fn(), ask: vi.fn() };
  const senderControl = {
    text: vi.fn(() => Promise.resolve(undefined)),
    flush: vi.fn(),
    handleButton: vi.fn(),
    drop: vi.fn(),
    dispose: vi.fn(),
  };
  const sender = { port: senderPort, control: senderControl, wire: vi.fn() };
  const outboxWire = vi.fn();
  const outboxOnChannelBroken = vi.fn();
  class Outbox {
    wire = outboxWire;
    onChannelBroken = outboxOnChannelBroken;
  }
  class ReplyIdsStore {}
  class HostStateStore {}
  class SessionPrefsStore {}
  const host = { kind: 'host' };
  const reloader = { wire: vi.fn(), announce: vi.fn(() => Promise.resolve()) };
  const installer = { wire: vi.fn(), announce: vi.fn(() => Promise.resolve()) };
  const shell = { kind: 'shell' };
  const presenter = { pluginOp: vi.fn(), reload: vi.fn() };
  const feature = {
    visibleCommands: vi.fn(() => ['/help']),
    inbound: { message: vi.fn() },
    wire: vi.fn(),
    install: vi.fn(),
    restoreCurrentSession: vi.fn(),
    releaseAll: vi.fn(),
    disposeAll: vi.fn(() => Promise.resolve()),
  };
  const stopUpdateCheck = vi.fn();
  const startUpdateCheck = vi.fn(() => stopUpdateCheck);
  const attachHostLifecycle = vi.fn();
  return {
    platformRuntime,
    chat,
    connection,
    senderPort,
    senderControl,
    sender,
    outboxWire,
    outboxOnChannelBroken,
    Outbox,
    ReplyIdsStore,
    HostStateStore,
    SessionPrefsStore,
    host,
    reloader,
    installer,
    shell,
    presenter,
    feature,
    stopUpdateCheck,
    startUpdateCheck,
    attachHostLifecycle,
    createHostAdapter: vi.fn(() => host),
    createReloader: vi.fn(() => reloader),
    createPluginInstaller: vi.fn(() => installer),
    createShellPort: vi.fn(() => shell),
    createFeatureRuntime: vi.fn(() => feature),
    createPluginResultPresenter: vi.fn(() => presenter),
    renderLifecycleNotice: vi.fn((notice: 'started' | 'stopped') => `notice:${notice}`),
    createPlatformConnection: vi.fn(() => connection),
    createOutbound: vi.fn(() => sender),
  };
});

vi.mock('../../src/features/index.ts', () => ({
  createFeatureRuntime: mocks.createFeatureRuntime,
  createPluginResultPresenter: mocks.createPluginResultPresenter,
  renderLifecycleNotice: mocks.renderLifecycleNotice,
}));
vi.mock('../../src/platform/index.ts', () => ({
  createPlatformConnection: mocks.createPlatformConnection,
  REPLY_WINDOW_MS: 30_000,
}));
vi.mock('../../src/persistence/index.ts', () => ({
  ReplyIdsStore: mocks.ReplyIdsStore,
  HostStateStore: mocks.HostStateStore,
  SessionPrefsStore: mocks.SessionPrefsStore,
}));
vi.mock('../../src/host/index.ts', () => ({
  createHostAdapter: mocks.createHostAdapter,
  createReloader: mocks.createReloader,
  createPluginInstaller: mocks.createPluginInstaller,
  startUpdateCheck: mocks.startUpdateCheck,
  attachHostLifecycle: mocks.attachHostLifecycle,
}));
vi.mock('../../src/transport/index.ts', () => ({
  Outbox: mocks.Outbox,
  createOutbound: mocks.createOutbound,
}));
vi.mock('../../src/shell/index.ts', () => ({ createShellPort: mocks.createShellPort }));

const CONFIG = { appId: 'app-1', debug: false } as unknown as QQTermConfig;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const options = { profileDir: '/profile' };

function makeRoot(onCommandsReady = vi.fn(), agents = {} as DshAgentRegistry): GatewayRoot {
  return new GatewayRoot({} as Context, agents, CONFIG, logger, {
    ...options,
    onCommandsReady,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.connection.attach.mockReturnValue(mocks.platformRuntime);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GatewayRoot 装配顺序', () => {
  it('构造只建各层根对象，不注入、不注册、不启动', () => {
    const root = makeRoot();

    expect(mocks.createHostAdapter).toHaveBeenCalledWith(expect.anything(), logger);
    expect(mocks.createPlatformConnection).toHaveBeenCalledWith(CONFIG, logger, {
      gatewayDir: expect.any(String),
      mediaRoot: expect.any(String),
    });
    expect(mocks.createFeatureRuntime).toHaveBeenCalledWith(CONFIG, logger);
    expect(mocks.createOutbound).toHaveBeenCalledWith(logger);
    expect(mocks.createReloader).toHaveBeenCalledWith(expect.anything(), logger);
    expect(mocks.createPluginInstaller).toHaveBeenCalledWith(expect.anything(), logger);
    expect(mocks.createShellPort).toHaveBeenCalledWith(CONFIG);
    expect(root.features).toBe(mocks.feature);
    expect(mocks.connection.wire).not.toHaveBeenCalled();
    expect(mocks.outboxWire).not.toHaveBeenCalled();
    expect(mocks.sender.wire).not.toHaveBeenCalled();
    expect(mocks.reloader.wire).not.toHaveBeenCalled();
    expect(mocks.installer.wire).not.toHaveBeenCalled();
    expect(mocks.feature.wire).not.toHaveBeenCalled();
    expect(mocks.feature.install).not.toHaveBeenCalled();
    expect(mocks.connection.attach).not.toHaveBeenCalled();
    expect(mocks.outboxOnChannelBroken).not.toHaveBeenCalled();
    expect(mocks.startUpdateCheck).not.toHaveBeenCalled();
    expect(mocks.platformRuntime.start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wire 注入依赖并接好处理器，但不启动连接和定时器', () => {
    const onCommandsReady = vi.fn();
    const agents = {} as DshAgentRegistry;
    const root = makeRoot(onCommandsReady, agents);

    root.wire();

    expect(mocks.connection.wire).toHaveBeenCalledWith({
      replyPersistence: expect.any(mocks.ReplyIdsStore),
    });
    expect(mocks.outboxWire).toHaveBeenCalledWith({ classify: mocks.chat.classify });
    expect(mocks.sender.wire).toHaveBeenCalledWith({
      chat: mocks.chat,
      outbox: expect.any(mocks.Outbox),
      sendFile: mocks.connection.sendFile,
      sendImage: mocks.connection.sendImage,
      isOwner: mocks.chat.isOwner,
    });
    expect(mocks.reloader.wire).toHaveBeenCalledWith({
      store: expect.any(mocks.HostStateStore),
      present: expect.any(Function),
    });
    expect(mocks.installer.wire).toHaveBeenCalledWith({
      store: expect.any(mocks.HostStateStore),
      present: expect.any(Function),
    });
    expect(mocks.createPluginResultPresenter).toHaveBeenCalledWith(mocks.senderPort);
    expect(mocks.feature.wire).toHaveBeenCalledWith({
      agents,
      host: mocks.host,
      outbound: mocks.senderPort,
      shell: mocks.shell,
      reloader: mocks.reloader,
      installer: mocks.installer,
      prefs: expect.any(mocks.SessionPrefsStore),
      fallbackWorkspacePath: expect.any(String),
    });
    const reloadState = { phase: 'done', startedAt: 1 };
    const pluginState = { phase: 'done', action: 'enable', target: 'dsh-x', startedAt: 2 };
    const reloadPresent = mocks.reloader.wire.mock.calls[0]![0].present as (state: unknown) => void;
    const installerPresent = mocks.installer.wire.mock.calls[0]![0].present as (state: unknown) => void;
    reloadPresent(reloadState);
    installerPresent(pluginState);
    expect(mocks.presenter.reload).toHaveBeenCalledWith(reloadState);
    expect(mocks.presenter.pluginOp).toHaveBeenCalledWith(pluginState);
    expect(mocks.feature.install).toHaveBeenCalledTimes(1);
    expect(onCommandsReady).toHaveBeenCalledWith(expect.any(Function));
    const readyCommands = (onCommandsReady.mock.calls[0]![0] as () => readonly string[])();
    expect(readyCommands).toEqual(mocks.feature.visibleCommands());
    expect(mocks.connection.attach).toHaveBeenCalledTimes(1);
    expect(mocks.outboxOnChannelBroken).toHaveBeenCalledTimes(1);
    expect(mocks.startUpdateCheck).not.toHaveBeenCalled();
    expect(mocks.platformRuntime.start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(() => root.wire()).toThrow('网关已 wire');
  });

  it('wire 接的处理器把入站、点击与连接状态交回各层', async () => {
    const root = makeRoot();
    root.wire();
    const handlers = mocks.connection.attach.mock.calls[0]![0] as PlatformHandlers;
    const message = { text: '你好', attachments: [] };
    mocks.senderControl.handleButton.mockReturnValue(true);

    await handlers.inbound(message as never);
    expect(mocks.senderControl.flush).toHaveBeenCalledTimes(1);
    expect(mocks.feature.inbound.message).toHaveBeenCalledWith(message);
    expect(handlers.button('raw', 'user-1')).toBe(true);
    expect(mocks.senderControl.handleButton).toHaveBeenCalledWith('raw', 'user-1');

    handlers.connected('ready');
    expect(mocks.senderPort.text).toHaveBeenCalledWith('notice:started');
    expect(mocks.feature.restoreCurrentSession).toHaveBeenCalledTimes(1);
    expect(mocks.reloader.announce).toHaveBeenCalledTimes(1);
    expect(mocks.installer.announce).toHaveBeenCalledTimes(1);
    expect(mocks.platformRuntime.syncPanels).toHaveBeenCalledWith(expect.any(Function));
    expect(mocks.platformRuntime.syncMenu).toHaveBeenCalledWith(expect.any(Function));
    const panelCommands = (mocks.platformRuntime.syncPanels.mock.calls[0]![0] as () => readonly string[])();
    const menuCommands = (mocks.platformRuntime.syncMenu.mock.calls[0]![0] as () => readonly string[])();
    expect(panelCommands).toEqual(mocks.feature.visibleCommands());
    expect(menuCommands).toEqual(mocks.feature.visibleCommands());

    handlers.disconnected('offline');
    expect(mocks.senderControl.drop).toHaveBeenCalledTimes(1);
    expect(mocks.feature.releaseAll).toHaveBeenCalledWith('gateway');

    const onChannelBroken = mocks.outboxOnChannelBroken.mock.calls[0]![0] as (reason: string) => void;
    onChannelBroken('expired');
    expect(mocks.feature.releaseAll).toHaveBeenLastCalledWith('auth: expired');
  });

  it('start 必须先 wire，先启动连接再启动更新检查；stop 按序收尾且只做一次', async () => {
    const root = makeRoot();
    expect(() => root.start()).toThrow('网关尚未 wire');

    root.wire();
    root.start();
    expect(mocks.platformRuntime.start).toHaveBeenCalledTimes(1);
    expect(mocks.startUpdateCheck).toHaveBeenCalledWith(mocks.installer, logger);
    const order = (fn: { mock: { invocationCallOrder: number[] } }): number => fn.mock.invocationCallOrder[0]!;
    expect(order(mocks.platformRuntime.start)).toBeLessThan(order(mocks.startUpdateCheck));

    await root.stop();
    expect(order(mocks.stopUpdateCheck)).toBeLessThan(order(mocks.platformRuntime.stop));
    expect(order(mocks.platformRuntime.stop)).toBeLessThan(order(mocks.feature.disposeAll));
    expect(order(mocks.feature.disposeAll)).toBeLessThan(order(mocks.senderControl.dispose));
    expect(order(mocks.senderControl.drop)).toBeLessThan(order(mocks.platformRuntime.dispose));

    await root.stop();
    expect(mocks.stopUpdateCheck).toHaveBeenCalledTimes(1);
    expect(mocks.platformRuntime.stop).toHaveBeenCalledTimes(1);
    expect(mocks.feature.disposeAll).toHaveBeenCalledTimes(1);
    expect(mocks.platformRuntime.dispose).toHaveBeenCalledTimes(1);
  });

  it('bootstrapGateway 只 wire 并注册宿主生命周期，启动和停止由生命周期触发', async () => {
    await bootstrapGateway({} as Context, {} as DshAgentRegistry, CONFIG, logger, options);

    expect(mocks.connection.attach).toHaveBeenCalledTimes(1);
    expect(mocks.platformRuntime.start).not.toHaveBeenCalled();
    expect(mocks.attachHostLifecycle).toHaveBeenCalledTimes(1);
    const lifecycle = mocks.attachHostLifecycle.mock.calls[0]![1] as {
      name: string;
      onStart: () => void;
      onStop: () => Promise<void>;
    };
    expect(lifecycle.name).toBe('qqterm.lifecycle');

    lifecycle.onStart();
    expect(mocks.platformRuntime.start).toHaveBeenCalledTimes(1);
    expect(mocks.startUpdateCheck).toHaveBeenCalledTimes(1);

    await lifecycle.onStop();
    expect(mocks.platformRuntime.stop).toHaveBeenCalledTimes(1);
  });

  it('首次连接就发一次已启动：resumed 首次接上也发，重连不再重复', () => {
    const root = makeRoot();
    root.wire();
    const handlers = mocks.connection.attach.mock.calls[0]![0] as PlatformHandlers;

    handlers.connected('resumed');
    handlers.connected('ready');
    handlers.disconnected('offline');
    handlers.connected('ready');

    expect(mocks.renderLifecycleNotice.mock.calls).toEqual([['started']]);
    expect(mocks.senderPort.text.mock.calls).toEqual([['notice:started']]);
  });

  it('还有连接时 stop 在断开前发已退出且只发一次', async () => {
    const root = makeRoot();
    root.wire();
    const handlers = mocks.connection.attach.mock.calls[0]![0] as PlatformHandlers;
    root.start();
    handlers.connected('ready');
    await root.stop();
    await root.stop();

    expect(mocks.senderControl.text).toHaveBeenCalledTimes(1);
    expect(mocks.senderControl.text).toHaveBeenCalledWith('notice:stopped');
    const order = (fn: { mock: { invocationCallOrder: number[] } }): number => fn.mock.invocationCallOrder[0]!;
    expect(order(mocks.stopUpdateCheck)).toBeLessThan(order(mocks.senderControl.text));
    expect(order(mocks.senderControl.text)).toBeLessThan(order(mocks.platformRuntime.stop));
  });

  it('未连接或已断开时 stop 不发退出通知', async () => {
    const root = makeRoot();
    root.wire();
    await root.stop();
    expect(mocks.senderControl.text).not.toHaveBeenCalled();

    const root2 = makeRoot();
    root2.wire();
    const handlers = mocks.connection.attach.mock.calls[1]![0] as PlatformHandlers;
    handlers.connected('ready');
    handlers.disconnected('offline');
    await root2.stop();
    expect(mocks.senderControl.text).not.toHaveBeenCalled();
  });

  it('退出通知发不出去时最多等 3 秒，然后照常停止', async () => {
    mocks.senderControl.text.mockReturnValueOnce(new Promise(() => {}));
    const root = makeRoot();
    root.wire();
    const handlers = mocks.connection.attach.mock.calls[0]![0] as PlatformHandlers;
    handlers.connected('ready');

    const stopping = root.stop();
    await vi.advanceTimersByTimeAsync(2999);
    expect(mocks.platformRuntime.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(mocks.platformRuntime.stop).toHaveBeenCalledTimes(1);
    expect(mocks.platformRuntime.dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('退出通知发送失败不阻断停止', async () => {
    mocks.senderControl.text.mockRejectedValueOnce(new Error('offline'));
    const root = makeRoot();
    root.wire();
    const handlers = mocks.connection.attach.mock.calls[0]![0] as PlatformHandlers;
    handlers.connected('ready');

    await expect(root.stop()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith('退出通知发送失败: offline');
    expect(mocks.platformRuntime.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
