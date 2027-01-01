import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { QQTermConfig } from '../../src/config.ts';
import type { DshAgentRegistry } from '../../src/features/index.ts';
import type { PlatformHandlers } from '../../src/platform/index.ts';
import { GatewayRoot, bootstrapGateway } from '../../src/gateway/bootstrap.ts';

const mocks = vi.hoisted(() => {
  const platformPorts = { chat: { classify: vi.fn(), isOwner: vi.fn() }, sendFile: vi.fn(), sendImage: vi.fn() };
  const connection = {
    wire: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(() => Promise.resolve()),
    refreshCommands: vi.fn(() => Promise.resolve()),
  };
  const senderPort = { text: vi.fn(), file: vi.fn(), image: vi.fn(), ask: vi.fn() };
  const senderPorts = { port: senderPort, button: vi.fn() };
  const sender = {
    wire: vi.fn(),
    stop: vi.fn(() => Promise.resolve()),
  };
  class ReplyIdsStore {}
  class HostStateStore {}
  class SessionPrefsStore {}
  const host = { kind: 'host' };
  const installerPort = { kind: 'installer-port' };
  const installer = {
    wire: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  };
  const shell = { kind: 'shell' };
  const presenter = { pluginOp: vi.fn() };
  const featurePorts = {
    inbound: { message: vi.fn() },
    visibleCommands: vi.fn(() => ['/help']),
  };
  const feature = {
    wire: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(() => Promise.resolve()),
  };
  const attachHostLifecycle = vi.fn();
  return {
    platformPorts,
    connection,
    senderPort,
    senderPorts,
    sender,
    ReplyIdsStore,
    HostStateStore,
    SessionPrefsStore,
    host,
    installerPort,
    installer,
    shell,
    presenter,
    featurePorts,
    feature,
    attachHostLifecycle,
    createHostAdapter: vi.fn(() => host),
    createPluginInstaller: vi.fn(() => installer),
    createShellPort: vi.fn(() => shell),
    createFeatureRuntime: vi.fn(() => feature),
    createPluginResultPresenter: vi.fn(() => presenter),
    createPlatformConnection: vi.fn(() => connection),
    createOutbound: vi.fn(() => sender),
  };
});

vi.mock('../../src/features/index.ts', () => ({
  createFeatureRuntime: mocks.createFeatureRuntime,
  createPluginResultPresenter: mocks.createPluginResultPresenter,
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
  createPluginInstaller: mocks.createPluginInstaller,
  attachHostLifecycle: mocks.attachHostLifecycle,
}));
vi.mock('../../src/transport/index.ts', () => ({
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
  mocks.connection.wire.mockReturnValue(mocks.platformPorts);
  mocks.sender.wire.mockReturnValue(mocks.senderPorts);
  mocks.installer.wire.mockReturnValue(mocks.installerPort);
  mocks.feature.wire.mockReturnValue(mocks.featurePorts);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GatewayRoot 装配顺序', () => {
  it('构造只建各层根对象，不注入、不注册、不启动', () => {
    makeRoot();

    expect(mocks.createHostAdapter).toHaveBeenCalledWith(expect.anything(), logger);
    expect(mocks.createPlatformConnection).toHaveBeenCalledWith(CONFIG, logger, {
      gatewayDir: expect.any(String),
      mediaRoot: expect.any(String),
    });
    expect(mocks.createFeatureRuntime).toHaveBeenCalledWith(CONFIG, logger);
    expect(mocks.createOutbound).toHaveBeenCalledWith(logger);
    expect(mocks.createPluginInstaller).toHaveBeenCalledWith(expect.anything(), logger);
    expect(mocks.createShellPort).toHaveBeenCalledWith(CONFIG);
    expect(mocks.connection.wire).not.toHaveBeenCalled();
    expect(mocks.sender.wire).not.toHaveBeenCalled();
    expect(mocks.installer.wire).not.toHaveBeenCalled();
    expect(mocks.feature.wire).not.toHaveBeenCalled();
    expect(mocks.installer.start).not.toHaveBeenCalled();
    expect(mocks.installer.stop).not.toHaveBeenCalled();
    expect(mocks.feature.start).not.toHaveBeenCalled();
    expect(mocks.feature.stop).not.toHaveBeenCalled();
    expect(mocks.connection.start).not.toHaveBeenCalled();
    expect(mocks.connection.stop).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wire 只注入依赖并接好各层端口，不启动连接和定时器', () => {
    const onCommandsReady = vi.fn();
    const agents = {} as DshAgentRegistry;
    const root = makeRoot(onCommandsReady, agents);

    root.wire();

    expect(mocks.connection.wire).toHaveBeenCalledWith(
      { replyPersistence: expect.any(mocks.ReplyIdsStore), isSessionFeatureEnabled: expect.any(Function) },
      {
        inbound: expect.any(Function),
        button: expect.any(Function),
        visibleCommands: expect.any(Function),
      },
    );
    expect(mocks.sender.wire).toHaveBeenCalledWith({
      chat: mocks.platformPorts.chat,
      classify: mocks.platformPorts.chat.classify,
      sendFile: mocks.platformPorts.sendFile,
      sendImage: mocks.platformPorts.sendImage,
      isOwner: mocks.platformPorts.chat.isOwner,
      onChannelBroken: expect.any(Function),
    });
    expect(mocks.createPluginResultPresenter).toHaveBeenCalledWith(mocks.senderPort);
    expect(mocks.installer.wire).toHaveBeenCalledWith({
      store: expect.any(mocks.HostStateStore),
      present: expect.any(Function),
    });
    expect(mocks.feature.wire).toHaveBeenCalledWith({
      agents,
      host: mocks.host,
      outbound: mocks.senderPort,
      shell: mocks.shell,
      installer: mocks.installerPort,
      prefs: expect.any(mocks.SessionPrefsStore),
      fallbackWorkspacePath: expect.any(String),
      refreshCommands: expect.any(Function),
    });
    const pluginState = { phase: 'done', action: 'enable', target: 'dsh-x', startedAt: 2 };
    const installerPresent = mocks.installer.wire.mock.calls[0]![0].present as (state: unknown) => void;
    installerPresent(pluginState);
    expect(mocks.presenter.pluginOp).toHaveBeenCalledWith(pluginState);
    expect(onCommandsReady).toHaveBeenCalledWith(mocks.featurePorts.visibleCommands);
    expect(mocks.sender.wire).toHaveBeenCalledTimes(1);
    expect(mocks.connection.start).not.toHaveBeenCalled();
    expect(mocks.installer.start).not.toHaveBeenCalled();
    expect(mocks.feature.start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(() => root.wire()).toThrow('网关已 wire');
  });

  it('wire 交给平台的端口把入站、点击与命令查询送到对应层', async () => {
    const root = makeRoot();
    root.wire();
    const handlers = mocks.connection.wire.mock.calls[0]![1] as PlatformHandlers;
    const message = { text: '你好', attachments: [] };
    mocks.senderPorts.button.mockReturnValue(true);

    await handlers.inbound(message as never);
    expect(mocks.featurePorts.inbound.message).toHaveBeenCalledWith(message);
    expect(handlers.button('raw', 'user-1')).toBe(true);
    expect(mocks.senderPorts.button).toHaveBeenCalledWith('raw', 'user-1');
    expect(handlers.visibleCommands()).toEqual(mocks.featurePorts.visibleCommands());
  });

  it('start 自下而上启动；stop 自上而下收尾且只做一次', async () => {
    const root = makeRoot();
    expect(() => root.start()).toThrow('网关尚未 wire');

    root.wire();
    root.start();
    expect(mocks.connection.start).toHaveBeenCalledTimes(1);
    expect(mocks.installer.start).toHaveBeenCalledTimes(1);
    expect(mocks.feature.start).toHaveBeenCalledTimes(1);
    const order = (fn: { mock: { invocationCallOrder: number[] } }): number => fn.mock.invocationCallOrder[0]!;
    expect(order(mocks.connection.start)).toBeLessThan(order(mocks.installer.start));
    expect(order(mocks.installer.start)).toBeLessThan(order(mocks.feature.start));

    await root.stop();
    expect(order(mocks.feature.stop)).toBeLessThan(order(mocks.installer.stop));
    expect(order(mocks.installer.stop)).toBeLessThan(order(mocks.sender.stop));
    expect(order(mocks.sender.stop)).toBeLessThan(order(mocks.connection.stop));

    await root.stop();
    expect(mocks.feature.stop).toHaveBeenCalledTimes(1);
    expect(mocks.installer.stop).toHaveBeenCalledTimes(1);
    expect(mocks.sender.stop).toHaveBeenCalledTimes(1);
    expect(mocks.connection.stop).toHaveBeenCalledTimes(1);
  });

  it('bootstrapGateway 只 wire 并注册宿主生命周期，启动和停止由生命周期触发', async () => {
    await bootstrapGateway({} as Context, {} as DshAgentRegistry, CONFIG, logger, options);

    expect(mocks.connection.wire).toHaveBeenCalledTimes(1);
    expect(mocks.connection.start).not.toHaveBeenCalled();
    expect(mocks.attachHostLifecycle).toHaveBeenCalledTimes(1);
    const lifecycle = mocks.attachHostLifecycle.mock.calls[0]![1] as {
      name: string;
      onStart: () => void;
      onStop: () => Promise<void>;
    };
    expect(lifecycle.name).toBe('qqterm.lifecycle');

    lifecycle.onStart();
    expect(mocks.connection.start).toHaveBeenCalledTimes(1);
    expect(mocks.installer.start).toHaveBeenCalledTimes(1);
    expect(mocks.feature.start).toHaveBeenCalledTimes(1);

    await lifecycle.onStop();
    expect(mocks.connection.stop).toHaveBeenCalledTimes(1);
    expect(mocks.installer.stop).toHaveBeenCalledTimes(1);
    expect(mocks.feature.stop).toHaveBeenCalledTimes(1);
  });

  it('通道失效走正常停止流程，只停一次', async () => {
    const root = makeRoot();
    root.wire();
    const deps = mocks.sender.wire.mock.calls[0]![0] as { onChannelBroken: (reason: string) => void };
    const onChannelBroken = deps.onChannelBroken;

    onChannelBroken('expired');
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.feature.stop).toHaveBeenCalledTimes(1);
    expect(mocks.connection.stop).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('通道失效，停止网关: expired');

    await root.stop();
    expect(mocks.connection.stop).toHaveBeenCalledTimes(1);
  });

  it('stop 先停功能层，再停后台任务与投递，不依赖连接状态', async () => {
    const root = makeRoot();
    root.wire();
    await root.stop();

    const order = (fn: { mock: { invocationCallOrder: number[] } }): number => fn.mock.invocationCallOrder[0]!;
    expect(order(mocks.feature.stop)).toBeLessThan(order(mocks.installer.stop));
    expect(order(mocks.installer.stop)).toBeLessThan(order(mocks.sender.stop));
    expect(order(mocks.sender.stop)).toBeLessThan(order(mocks.connection.stop));
    expect(mocks.feature.stop).toHaveBeenCalledTimes(1);
  });
});
