import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFeatureRuntime } from '../../src/features/runtime.ts';
import type { FeatureRuntimeDeps } from '../../src/features/runtime.ts';
import type { Logger } from '../../src/types.ts';

const mocks = vi.hoisted(() => {
  const manager = {
    restoreCurrentSession: vi.fn(async () => ({ kind: 'ok' as const, sessionId: 's1' })),
    disposeAll: vi.fn(async () => {}),
    findBySessionId: vi.fn(() => undefined),
    currentSessionId: vi.fn(() => undefined),
    retryLastPrompt: vi.fn(),
  };
  const outbound = { text: vi.fn(), file: vi.fn(), image: vi.fn(), ask: vi.fn() };
  const router = { install: vi.fn() };
  const commands = { visible: vi.fn(() => []) };
  const inbound = { message: vi.fn() };
  const presenter = vi.fn(() => '');
  return { manager, outbound, router, commands, inbound, presenter };
});

vi.mock('../../src/features/session/index.ts', () => ({
  SessionManager: class { constructor() { return mocks.manager; } },
}));
vi.mock('../../src/features/session-source.ts', () => ({ createSessionPresenter: () => mocks.presenter }));
vi.mock('../../src/features/outbound.ts', () => ({
  createOutboundRouter: () => mocks.router,
  sessionViewOf: () => ({ currentSessionId: () => undefined }),
}));
vi.mock('../../src/features/commands/index.ts', () => ({ buildCommandRegistry: () => mocks.commands }));
vi.mock('../../src/features/session/inbound.ts', () => ({ createSessionInbound: () => mocks.inbound }));
vi.mock('../../src/features/question-channel.ts', () => ({
  QuestionChannel: class { handleRequest = vi.fn(); hasPending = vi.fn(); answer = vi.fn(); replayPending = vi.fn(); cancelPending = vi.fn(); handoffPending = vi.fn(); },
}));
vi.mock('../../src/features/approval-channel.ts', () => ({
  ApprovalChannel: class { handleRequest = vi.fn(); replayPending = vi.fn(); cancelPending = vi.fn(); handoffPending = vi.fn(); },
}));
vi.mock('../../src/features/retry-channel.ts', () => ({
  RetryChannel: class { offer = vi.fn(); cancelPending = vi.fn(); },
}));
vi.mock('../../src/features/session-confirm.ts', () => ({
  SessionConfirmChannel: class { offer = vi.fn(); cancelPending = vi.fn(); },
}));
vi.mock('../../src/features/format/inline.ts', () => ({ commandLink: (command: string, label: string) => `${label} ${command}` }));
vi.mock('../../src/features/session/session-id.ts', () => ({ displaySessionId: (id: string) => id }));
vi.mock('../../src/features/file-links.ts', () => ({ createSessionLinkRewriter: () => (_sessionId: string, text: string) => text }));

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function makeRuntime() {
  return createFeatureRuntime({ maxQueue: 1, gitSummary: { maxFiles: 1 } } as never, logger);
}

function makeDeps(hostOnRequests = vi.fn()): FeatureRuntimeDeps {
  return {
    agents: {} as never,
    host: { onRequests: hostOnRequests } as never,
    outbound: mocks.outbound as never,
    shell: {} as never,
    installer: {} as never,
    prefs: {} as never,
    fallbackWorkspacePath: '/workspace',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.manager.restoreCurrentSession.mockResolvedValue({ kind: 'ok', sessionId: 's1' });
  mocks.manager.disposeAll.mockResolvedValue(undefined);
  mocks.manager.currentSessionId.mockReturnValue(undefined);
  mocks.manager.findBySessionId.mockReturnValue(undefined);
  mocks.commands.visible.mockReturnValue([]);
});

describe('FeatureRuntime 生命周期', () => {
  it('wire 注入依赖并在内部安装宿主回调，只允许一次', () => {
    const runtime = makeRuntime();
    const onRequests = vi.fn();
    expect(() => runtime.start()).toThrow('功能层尚未 wire');

    const ports = runtime.wire(makeDeps(onRequests));

    expect(mocks.router.install).toHaveBeenCalledTimes(1);
    expect(onRequests).toHaveBeenCalledTimes(1);
    expect(() => runtime.wire(makeDeps())).toThrow('功能层已 wire');
    expect(ports.inbound).toBe(mocks.inbound);
    expect(ports.visibleCommands()).toEqual([]);
  });

  it('start 提交一次启动通知并恢复当前会话；重复启动被拒绝', async () => {
    const runtime = makeRuntime();
    runtime.wire(makeDeps());

    runtime.start();
    await Promise.resolve();

    expect(mocks.outbound.text.mock.calls).toEqual([['🔌 qqterm 已启动']]);
    expect(mocks.manager.restoreCurrentSession).toHaveBeenCalledTimes(1);
    expect(() => runtime.start()).toThrow('功能层已启动');
  });

  it('stop 提交退出通知并收尾会话；可重复调用，未启动时不发通知', async () => {
    const runtime = makeRuntime();
    runtime.wire(makeDeps());
    runtime.start();

    await runtime.stop();
    await runtime.stop();

    expect(mocks.outbound.text.mock.calls.map(call => call[0])).toEqual(['🔌 qqterm 已启动', '🔌 qqterm 已退出']);
    expect(mocks.manager.disposeAll).toHaveBeenCalledTimes(1);

    const idle = makeRuntime();
    idle.wire(makeDeps());
    await idle.stop();
    expect(mocks.manager.disposeAll).toHaveBeenCalledTimes(1);
  });

  it('启动恢复失败时通过出站端口给出重试入口；已停止不再补发', async () => {
    let resolveRestore!: (outcome: { kind: 'failed'; sessionId: string; locked: boolean; message: string }) => void;
    mocks.manager.restoreCurrentSession.mockReturnValueOnce(new Promise((resolve) => { resolveRestore = resolve; }));
    const runtime = makeRuntime();
    runtime.wire(makeDeps());
    runtime.start();

    resolveRestore({ kind: 'failed', sessionId: 's1', locked: false, message: 'busy' });
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.outbound.text.mock.calls).toEqual([
      ['🔌 qqterm 已启动'],
      [`⚠️ 上次的会话没能恢复（宿主报错）\n重试恢复 /sessions resume s1`],
    ]);

    let resolveStoppedRestore!: (outcome: { kind: 'failed'; sessionId: string; locked: boolean; message: string }) => void;
    mocks.manager.restoreCurrentSession.mockReturnValueOnce(new Promise((resolve) => { resolveStoppedRestore = resolve; }));
    const stopped = makeRuntime();
    stopped.wire(makeDeps());
    stopped.start();
    const disposeBefore = mocks.manager.disposeAll.mock.calls.length;
    const stopping = stopped.stop();
    await Promise.resolve();
    expect(mocks.manager.disposeAll).toHaveBeenCalledTimes(disposeBefore);
    const callsAfterStop = mocks.outbound.text.mock.calls.length;
    resolveStoppedRestore({ kind: 'failed', sessionId: 's1', locked: true, message: 'locked' });
    await stopping;
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.manager.disposeAll).toHaveBeenCalledTimes(disposeBefore + 1);
    expect(mocks.outbound.text.mock.calls).toHaveLength(callsAfterStop);
  });

  it('恢复调用抛错只记日志，不阻断启动通知', async () => {
    mocks.manager.restoreCurrentSession.mockRejectedValueOnce(new Error('boom'));
    const runtime = makeRuntime();
    runtime.wire(makeDeps());
    runtime.start();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(logger.warn).toHaveBeenCalledWith('启动恢复会话失败: boom');
    expect(mocks.outbound.text).toHaveBeenCalledWith('🔌 qqterm 已启动');
  });
});
