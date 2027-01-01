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
    acceptsSession: vi.fn(() => false),
  };
  const outbound = { text: vi.fn(), file: vi.fn(), image: vi.fn(), ask: vi.fn() };
  const router = { install: vi.fn() };
  const commands = { visible: vi.fn(() => []) };
  const inbound = { message: vi.fn() };
  const presenter = vi.fn(() => '');
  const questionHandle = vi.fn();
  const approvalHandle = vi.fn();
  return { manager, outbound, router, commands, inbound, presenter, questionHandle, approvalHandle };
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
  QuestionChannel: class { handleRequest = mocks.questionHandle; hasPending = vi.fn(); answer = vi.fn(); replayPending = vi.fn(); cancelPending = vi.fn(); handoffPending = vi.fn(); },
}));
vi.mock('../../src/features/approval-channel.ts', () => ({
  ApprovalChannel: class { handleRequest = mocks.approvalHandle; hasPending = vi.fn(); replayPending = vi.fn(); cancelPending = vi.fn(); handoffPending = vi.fn(); },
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
  mocks.manager.acceptsSession.mockReturnValue(false);
  mocks.commands.visible.mockReturnValue([]);
});

describe('FeatureRuntime 生命周期', () => {
  it('提问与审批按总开关决定交给 QQ 还是交还宿主，缺 sessionId 一律交还', () => {
    let handlers: {
      question: (request: { sessionId?: string }, next: () => unknown) => unknown;
      approval: (request: { sessionId?: string }, next: () => unknown) => unknown;
    } | undefined;
    const onRequests = vi.fn((value: typeof handlers) => { handlers = value; });
    makeRuntime().wire(makeDeps(onRequests));
    expect(handlers).toBeDefined();

    const next = vi.fn();
    const request = { sessionId: 'sess-other' };
    handlers!.question(request, next);
    handlers!.approval(request, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(mocks.questionHandle).not.toHaveBeenCalled();
    expect(mocks.approvalHandle).not.toHaveBeenCalled();

    mocks.manager.acceptsSession.mockReturnValue(true);
    mocks.questionHandle.mockReturnValueOnce('question-result');
    mocks.approvalHandle.mockReturnValueOnce('approval-result');
    expect(handlers!.question(request, next)).toBe('question-result');
    expect(handlers!.approval(request, next)).toBe('approval-result');
    expect(mocks.manager.acceptsSession).toHaveBeenCalledWith('sess-other');
    expect(mocks.questionHandle).toHaveBeenCalledWith(request, next);
    expect(mocks.approvalHandle).toHaveBeenCalledWith(request, next);

    const missingNext = vi.fn();
    handlers!.question({}, missingNext);
    handlers!.approval({}, missingNext);
    expect(missingNext).toHaveBeenCalledTimes(2);
  });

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

  it('start 只提交一次启动通知，不自动恢复会话；重复启动被拒绝', async () => {
    const runtime = makeRuntime();
    runtime.wire(makeDeps());

    runtime.start();
    await Promise.resolve();

    expect(mocks.outbound.text.mock.calls).toEqual([['👋 欢迎使用 qqterm']]);
    expect(mocks.manager.restoreCurrentSession).not.toHaveBeenCalled();
    expect(() => runtime.start()).toThrow('功能层已启动');
  });

  it('stop 提交退出通知并收尾会话；可重复调用，未启动时不发通知', async () => {
    const runtime = makeRuntime();
    runtime.wire(makeDeps());
    runtime.start();

    await runtime.stop();
    await runtime.stop();

    expect(mocks.outbound.text.mock.calls.map(call => call[0])).toEqual(['👋 欢迎使用 qqterm', '👋 qqterm 先休息了，回头见']);
    expect(mocks.manager.disposeAll).toHaveBeenCalledTimes(1);

    const idle = makeRuntime();
    idle.wire(makeDeps());
    await idle.stop();
    expect(mocks.manager.disposeAll).toHaveBeenCalledTimes(1);
  });

  it('启动不触发宿主恢复调用', async () => {
    const runtime = makeRuntime();
    runtime.wire(makeDeps());
    runtime.start();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mocks.manager.restoreCurrentSession).not.toHaveBeenCalled();
    expect(mocks.outbound.text).toHaveBeenCalledWith('👋 欢迎使用 qqterm');
  });
});
