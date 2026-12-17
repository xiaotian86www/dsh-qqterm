import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostStateStore } from '../../src/persistence/index.ts';

const homes: string[] = [];
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qqterm-host-state-'));
  homes.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function key(profileDir: string): string {
  return createHash('sha1').update(profileDir).digest('hex').slice(0, 8);
}

function opPath(root: string, profileDir: string): string {
  return join(root, 'plugin-ops', `${key(profileDir)}.json`);
}

function updatePath(root: string, profileDir: string): string {
  return join(root, 'plugin-ops', `updates-${key(profileDir)}.json`);
}

function reloadPath(root: string, profileDir: string): string {
  return join(root, 'reload', `${key(profileDir)}.json`);
}

function putFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function store(root: string, profileDir = '/profiles/web'): HostStateStore {
  return new HostStateStore({ profileDir, homeDir: root });
}

describe('HostStateStore 插件操作状态', () => {
  it('写进去再读回来是同一份状态', () => {
    const root = home();
    const s = store(root);
    const state = {
      startedAt: 1_700_000_000_000,
      phase: 'done' as const,
      action: 'install' as const,
      target: 'dsh-foo@1.2.0',
      name: 'dsh-foo',
      version: '1.2.0',
      notify: true,
    };
    s.writePluginOp(state);
    expect(s.readPluginOp()).toEqual(state);
  });

  it('启用 / 停用的 action 能原样读写', () => {
    const root = home();
    const s = store(root);
    for (const action of ['enable', 'disable'] as const) {
      const state = { startedAt: 1, phase: 'done' as const, action, target: 'dsh-x' };
      s.writePluginOp(state);
      expect(s.readPluginOp()).toEqual(state);
    }
  });

  it('文件不存在时返回 undefined，不抛错', () => {
    expect(store(home()).readPluginOp()).toBeUndefined();
  });

  it('内容损坏时返回 undefined', () => {
    const root = home();
    putFile(opPath(root, '/profiles/web'), '{not json');
    expect(store(root).readPluginOp()).toBeUndefined();
  });

  it('action 非法时当作没有记录', () => {
    const root = home();
    putFile(opPath(root, '/profiles/web'), JSON.stringify({ action: 'remove', startedAt: 1, target: 'x' }), 'utf8');
    expect(store(root).readPluginOp()).toBeUndefined();
  });

  it('notify 清空后不落进文件', () => {
    const root = home();
    const s = store(root);
    s.writePluginOp({ startedAt: 1, phase: 'done', action: 'update', target: 'x', notify: true });
    s.writePluginOp({ startedAt: 1, phase: 'done', action: 'update', target: 'x', notify: undefined });
    expect(s.readPluginOp()?.notify).toBeUndefined();
    expect(readFileSync(opPath(root, '/profiles/web'), 'utf8')).not.toContain('notify');
  });

  it('按 profile 目录隔离', () => {
    const root = home();
    const web = store(root, '/profiles/web');
    const dev = store(root, '/profiles/qqdev');
    web.writePluginOp({ startedAt: 1, action: 'install', target: 'web-pkg' });
    dev.writePluginOp({ startedAt: 2, action: 'install', target: 'dev-pkg' });
    expect(web.readPluginOp()?.target).toBe('web-pkg');
    expect(dev.readPluginOp()?.target).toBe('dev-pkg');
    expect(opPath(root, '/profiles/web')).not.toBe(opPath(root, '/profiles/qqdev'));
  });
});

describe('HostStateStore 更新缓存', () => {
  it('按 profile 隔离，和操作状态文件不撞名', () => {
    const root = home();
    expect(updatePath(root, '/profiles/web')).not.toBe(opPath(root, '/profiles/web'));
    expect(updatePath(root, '/profiles/web')).not.toBe(updatePath(root, '/profiles/qqdev'));
  });

  it('写进去再读回来是同一份结果', () => {
    const root = home();
    const s = store(root);
    const cache = { checkedAt: 1_700_000_000_000, versions: { 'dsh-a': '2.0.0' } };
    s.writeUpdateCache(cache);
    expect(s.readUpdateCache()).toEqual(cache);
  });

  it('没有记录或内容损坏时返回 undefined', () => {
    expect(store(home()).readUpdateCache()).toBeUndefined();
    const root = home();
    putFile(updatePath(root, '/profiles/web'), '{not json');
    expect(store(root).readUpdateCache()).toBeUndefined();
  });

  it('versions 里的非字符串值丢掉，不污染列表', () => {
    const root = home();
    putFile(updatePath(root, '/profiles/web'), JSON.stringify({ checkedAt: 1, versions: { ok: '1.2.0', bad: 3 } }), 'utf8');
    expect(store(root).readUpdateCache()?.versions).toEqual({ ok: '1.2.0' });
  });
});

describe('HostStateStore 热重载状态', () => {
  it('写进去再读回来是同一份状态', () => {
    const root = home();
    const s = store(root);
    const state = {
      phase: 'done' as const,
      startedAt: 1_700_000_000_000,
      notify: true,
      restartReason: 'package-moved',
    };
    s.writeReloadState(state);
    expect(s.readReloadState()).toEqual(state);
  });

  it('文件不存在时返回 undefined，不抛错', () => {
    expect(store(home()).readReloadState()).toBeUndefined();
  });

  it('内容损坏时返回 undefined', () => {
    const root = home();
    putFile(reloadPath(root, '/profiles/web'), '{not json');
    expect(store(root).readReloadState()).toBeUndefined();
  });

  it('phase 非法时当作没有记录', () => {
    const root = home();
    putFile(reloadPath(root, '/profiles/web'), JSON.stringify({ phase: 'weird', startedAt: 1 }), 'utf8');
    expect(store(root).readReloadState()).toBeUndefined();
  });

  it('notify 清空后不落进文件', () => {
    const root = home();
    const s = store(root);
    s.writeReloadState({ phase: 'done', startedAt: 1, notify: true });
    s.writeReloadState({ phase: 'done', startedAt: 1, notify: undefined });
    expect(s.readReloadState()?.notify).toBeUndefined();
  });

  it('按 profile 目录隔离', () => {
    const root = home();
    const web = store(root, '/profiles/web');
    const dev = store(root, '/profiles/qqdev');
    web.writeReloadState({ phase: 'done', startedAt: 1 });
    dev.writeReloadState({ phase: 'failed', startedAt: 2, error: 'x' });
    expect(web.readReloadState()?.phase).toBe('done');
    expect(dev.readReloadState()?.error).toBe('x');
  });
});
