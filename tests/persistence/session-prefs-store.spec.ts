import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionPrefsStore } from '../../src/persistence/session-prefs-store.ts';

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-prefs-'));
  path = join(dir, 'model-prefs.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const store = (): SessionPrefsStore => new SessionPrefsStore({ path });

describe('SessionPrefsStore 并发安全（E3）', () => {
  it('写前合并：后写实例保留磁盘上其他写者的条目（多实例共存）', () => {
    const a = store();
    a.setSessionId('botA:peer1', 'session-a1');

    const b = store(); // 另一实例：load 读到 botA 的条目
    b.setSessionId('botB:peer2', 'session-b1');

    const disk = JSON.parse(readFileSync(path, 'utf8'));
    expect(disk.sessionIds).toEqual({
      'botA:peer1': 'session-a1',
      'botB:peer2': 'session-b1',
    });
  });

  it('内存覆盖磁盘同 key：本进程视角权威', () => {
    const a = store();
    a.setSessionId('k', 'old');

    const b = store();
    b.setSessionId('k', 'new');

    const disk = JSON.parse(readFileSync(path, 'utf8'));
    expect(disk.sessionIds.k).toBe('new');
    expect(b.getSessionId('k')).toBe('new');
  });

  it('写前重读合并：实例未重启时磁盘被外部写入的新 key 也不丢', () => {
    const a = store();
    a.setSessionId('k1', 'v1');

    // 外部进程（不经 a 的内存）直接写入了 k2
    const external = JSON.parse(readFileSync(path, 'utf8'));
    external.sessionIds.k2 = 'v2';
    writeFileSync(path, JSON.stringify(external), 'utf8');

    a.setSessionId('k1', 'v1-updated');

    const disk = JSON.parse(readFileSync(path, 'utf8'));
    expect(disk.sessionIds).toEqual({ k1: 'v1-updated', k2: 'v2' });
  });

  it('删除墓碑：clear 后并发写盘的旧值不复活', () => {
    const a = store();
    a.setSessionId('k', 's-one');

    // 外部进程写入了 k 的旧值（模拟另一写者把条目落盘）
    const external = JSON.parse(readFileSync(path, 'utf8'));
    external.sessionIds.k = 's-external';
    writeFileSync(path, JSON.stringify(external), 'utf8');

    a.clearSessionId('k'); // 本进程显式删除 → 墓碑

    const disk = JSON.parse(readFileSync(path, 'utf8'));
    expect('k' in disk.sessionIds).toBe(false);

    // 墓碑解除：重新 set 后正常落盘
    a.setSessionId('k', 's-two');
    expect(JSON.parse(readFileSync(path, 'utf8')).sessionIds.k).toBe('s-two');
  });

  it('原子写：崩溃不留半截 JSON（写入后文件始终可解析），tmp 带唯一后缀且已清理', () => {
    const a = store();
    for (let i = 0; i < 5; i += 1) {
      a.setSessionId(`k${i}`, `v${i}`);
      expect(() => JSON.parse(readFileSync(path, 'utf8'))).not.toThrow();
    }
    // 唯一后缀（pid+随机）：跨进程并发写互不覆盖对方的临时文件
    const leftovers = readdirSync(dir).filter((f) => f.endsWith('.tmp'));
    expect(leftovers).toEqual([]); // rename 后临时文件已清理
  });

  it('半截 JSON：load 报错可见，覆盖前备份原文件（丢失的映射可人工恢复）', () => {
    const corrupted = '{"sessionIds":{"k1":"v1","k2":"v2"'; // 尾部截断，前面条目完好
    writeFileSync(path, corrupted, 'utf8');
    const onError = vi.fn();

    const a = new SessionPrefsStore({ path, onError });
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('loadPrefs failed'));
    expect(a.getSessionId('k1')).toBeUndefined(); // 解析失败，内存为空

    a.setSessionId('fresh', 'v'); // 触发写入：覆盖损坏文件前应先备份

    const backups = readdirSync(dir).filter((f) => f.includes('.corrupted.'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe(corrupted); // 原文完整留证
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('已备份原文件'));
    expect(JSON.parse(readFileSync(path, 'utf8')).sessionIds.fresh).toBe('v');
  });

  it('损坏文件只备份一次（多次写入不堆积备份）', () => {
    writeFileSync(path, '{broken', 'utf8');
    const a = new SessionPrefsStore({ path });
    a.setSessionId('a', '1');
    a.setSessionId('b', '2');
    a.setSessionId('c', '3');
    expect(readdirSync(dir).filter((f) => f.includes('.corrupted.'))).toHaveLength(1);
  });
});

describe('SessionPrefsStore 回复目标', () => {
  it('写入后重启可读回（启动恢复用）', () => {
    store().setTarget('qqterm:app:chat', 'openid-1');
    expect(store().getTarget('qqterm:app:chat')).toBe('openid-1');
  });

  it('值不变不写盘（每条消息都调 touch，只有换人时才该写）', () => {
    const a = store();
    a.setTarget('k', 'openid-1');
    const writes = vi.spyOn(SessionPrefsStore.prototype as unknown as { write: () => void }, 'write');
    a.setTarget('k', 'openid-1');
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it('与旧文件兼容：没有 targets 段时 load 不报错，旧 dirs 段读回并保留', () => {
    writeFileSync(path, JSON.stringify({ sessionIds: { k: 's1' }, dirs: { k: 'D:/x' } }), 'utf8');
    const a = store();
    expect(a.getSessionId('k')).toBe('s1');
    expect(a.getTarget('k')).toBeUndefined();
    expect(a.getDirectory('k')).toBe('D:/x');

    a.setTarget('k', 'openid-1'); // 写入时补上 targets 段，且不丢旧条目
    const disk = JSON.parse(readFileSync(path, 'utf8'));
    expect(disk.sessionIds.k).toBe('s1');
    expect(disk.targets.k).toBe('openid-1');
    expect(disk.dirs.k).toBe('D:/x'); // 别人写的目录镜像不被覆盖掉
  });
});

describe('SessionPrefsStore 聊天工作目录', () => {
  it('写入后重启可读回（启动时优先用它当初值）', () => {
    store().setDirectory('qqterm:app:chat', 'D:/work');
    expect(store().getDirectory('qqterm:app:chat')).toBe('D:/work');
  });

  it('值不变不写盘', () => {
    const a = store();
    a.setDirectory('k', 'D:/work');
    const writes = vi.spyOn(SessionPrefsStore.prototype as unknown as { write: () => void }, 'write');
    a.setDirectory('k', 'D:/work');
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });
});

describe('SessionPrefsStore 工作区置顶', () => {
  it('最近置顶在前，重启后顺序不变', () => {
    const a = store();
    a.setWorkspacePinned('ws-1', true);
    a.setWorkspacePinned('ws-2', true);

    expect(a.getWorkspacePins()).toEqual(['ws-2', 'ws-1']);
    expect(store().getWorkspacePins()).toEqual(['ws-2', 'ws-1']);
  });

  it('取消置顶后并发写盘的旧值不复活', () => {
    const a = store();
    a.setWorkspacePinned('ws-1', true);

    // 外部写者把旧值又写回磁盘
    const external = JSON.parse(readFileSync(path, 'utf8'));
    external.workspacePins = ['ws-1'];
    writeFileSync(path, JSON.stringify(external), 'utf8');

    a.setWorkspacePinned('ws-1', false);

    expect(JSON.parse(readFileSync(path, 'utf8')).workspacePins).toEqual([]);
    expect(store().getWorkspacePins()).toEqual([]);
  });

  it('状态没变时不写盘；磁盘独有的置顶条目接在后面', () => {
    const a = store();
    a.setWorkspacePinned('ws-1', true);

    const writes = vi.spyOn(SessionPrefsStore.prototype as unknown as { write: () => void }, 'write');
    a.setWorkspacePinned('ws-1', true);
    expect(writes).not.toHaveBeenCalled();

    const external = JSON.parse(readFileSync(path, 'utf8'));
    external.workspacePins = ['ws-1', 'ws-2'];
    writeFileSync(path, JSON.stringify(external), 'utf8');

    a.setWorkspacePinned('ws-3', true);
    writes.mockRestore();
    expect(JSON.parse(readFileSync(path, 'utf8')).workspacePins).toEqual(['ws-3', 'ws-1', 'ws-2']);
  });
});

describe('SessionPrefsStore 会话名册', () => {
  it('盘上的 held 段不读，下一次写盘后消失', () => {
    writeFileSync(path, JSON.stringify({
      held: { 'qqterm:app:chat': ['s1'] },
      sessionIds: { 'qqterm:app:chat': 's1' },
    }), 'utf8');

    const a = store();
    expect(a.getSessionId('qqterm:app:chat')).toBe('s1');

    a.setSessionId('qqterm:app:chat', 's2');
    const disk = JSON.parse(readFileSync(path, 'utf8'));
    expect(disk.held).toBeUndefined();
    expect(disk.sessionIds).toEqual({ 'qqterm:app:chat': 's2' });
  });
});

describe('SessionPrefsStore 会话功能总开关', () => {
  it('默认开启，关闭后落盘并在新实例中保留', () => {
    const a = store();
    expect(a.getSessionFeatureEnabled()).toBe(true);

    a.setSessionFeatureEnabled(false);
    expect(JSON.parse(readFileSync(path, 'utf8')).sessionFeatureEnabled).toBe(false);
    expect(store().getSessionFeatureEnabled()).toBe(false);

    a.setSessionFeatureEnabled(true);
    expect(JSON.parse(readFileSync(path, 'utf8')).sessionFeatureEnabled).toBe(true);
    expect(store().getSessionFeatureEnabled()).toBe(true);
  });

  it('旧文件缺少字段时按开启读取，其他写入不覆盖已设置的总开关', () => {
    writeFileSync(path, JSON.stringify({ sessionIds: { k: 's1' } }), 'utf8');
    const a = store();
    expect(a.getSessionFeatureEnabled()).toBe(true);

    a.setSessionFeatureEnabled(false);
    const external = JSON.parse(readFileSync(path, 'utf8'));
    external.sessionIds.k2 = 's2';
    writeFileSync(path, JSON.stringify(external), 'utf8');

    a.setSessionId('k3', 's3');
    const disk = JSON.parse(readFileSync(path, 'utf8'));
    expect(disk.sessionFeatureEnabled).toBe(false);
    expect(disk.sessionIds).toEqual({ k: 's1', k2: 's2', k3: 's3' });
  });
});
