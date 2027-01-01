import { describe, it, expect, vi } from 'vitest';
import { SessionListing } from '../../../src/features/session/session-listing.ts';
import type { HostPort, HostSessionInfo } from '../../../src/features/host-port.ts';

function makeListing(sessions: readonly HostSessionInfo[]) {
  const sessionTitles = vi.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, `补读标题:${id}`])));
  const sessionWorktrees = vi.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, true])));
  const host = {
    listSessions: vi.fn(async () => sessions),
    listVisibleSessions: vi.fn(async () => sessions),
    archivedSessionIds: () => new Set<string>(),
    pinnedSessionIds: () => new Set<string>(),
    liveJobCounts: () => new Map<string, number>(),
    workspaceList: () => [{
      id: 'w1', title: 'repo', path: '/w', sessionIds: sessions.map((session) => session.id),
    }],
    sessionTitles,
    sessionWorktrees,
  } as unknown as HostPort;
  const agents = { list: () => [], get: () => undefined };
  const prefs = { getWorkspacePins: () => [] };
  const worktrees = { creations: () => [] };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const ctx = {
    sessionKey: () => 'qqterm:app:chat',
    currentSessionId: () => undefined,
    recordOf: () => undefined,
    pendingUserAction: () => undefined,
  };
  return {
    listing: new SessionListing(host, agents as never, prefs as never, worktrees as never, logger, ctx),
    sessionTitles,
    sessionWorktrees,
  };
}

const base = { createdAt: 100, live: false, isSeeded: false, blank: false, cwd: '/w' } as const;

describe('SessionListing 的标题与工作树标记', () => {
  it('宿主摘要带回来的 title / worktree 直接进条目，fillSessionDetails 只为未知项读日志', async () => {
    const { listing, sessionTitles, sessionWorktrees } = makeListing([
      { ...base, id: 's1', updatedAt: 300, title: '已命名', worktree: true },
      { ...base, id: 's2', updatedAt: 200 },
      { ...base, id: 's3', updatedAt: 100, title: '无树', worktree: false },
    ]);

    const groups = await listing.listWorkspaceGroups();
    const entries = groups.flatMap((group) => group.sessions);
    expect(entries.map((entry) => [entry.id, entry.title, entry.worktree])).toEqual([
      ['s1', '已命名', true],
      ['s2', undefined, undefined],
      ['s3', '无树', false],
    ]);
    expect(sessionTitles).not.toHaveBeenCalled();
    expect(sessionWorktrees).not.toHaveBeenCalled();

    await listing.fillSessionDetails(entries);
    expect(sessionTitles).toHaveBeenCalledTimes(1);
    expect(sessionTitles).toHaveBeenCalledWith(['s2']);
    expect(sessionWorktrees).toHaveBeenCalledTimes(1);
    expect(sessionWorktrees).toHaveBeenCalledWith(['s2']);
    expect(entries.map((entry) => [entry.id, entry.title, entry.worktree])).toEqual([
      ['s1', '已命名', true],
      ['s2', '补读标题:s2', true],
      ['s3', '无树', false],
    ]);
  });

  it('只有一项已知时只补另一项，已知的 false 不被当成未知重查', async () => {
    const { listing, sessionTitles, sessionWorktrees } = makeListing([
      { ...base, id: 's1', updatedAt: 300, title: '已有标题' },
      { ...base, id: 's2', updatedAt: 200, worktree: false },
    ]);

    const groups = await listing.listWorkspaceGroups();
    const entries = groups.flatMap((group) => group.sessions);
    await listing.fillSessionDetails(entries);

    expect(sessionTitles).toHaveBeenCalledWith(['s2']);
    expect(sessionWorktrees).toHaveBeenCalledWith(['s1']);
    expect(entries.map((entry) => [entry.id, entry.title, entry.worktree])).toEqual([
      ['s1', '已有标题', true],
      ['s2', '补读标题:s2', false],
    ]);
  });
});
