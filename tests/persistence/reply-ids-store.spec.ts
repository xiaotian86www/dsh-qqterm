import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ReplyIdsStore } from '../../src/persistence/index.ts';
import type { Logger, ReplyTarget } from '../../src/types.ts';

const TTL = 30 * 60 * 1000;
const target: ReplyTarget = { scope: 'c2c', targetId: 'u1' };

const dirs: string[] = [];
function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'reply-ids-'));
  dirs.push(dir);
  return join(dir, 'nested', 'reply-ids.json');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Logs { warns: string[] }
function logger(logs: Logs = { warns: [] }): Logger {
  return {
    info: () => {},
    warn: (message?: unknown) => { logs.warns.push(String(message)); },
    error: () => {},
    debug: () => {},
  };
}

function makeStore(file: string, options: { appId?: string; now?: () => number; logs?: Logs } = {}): ReplyIdsStore {
  return new ReplyIdsStore({
    appId: options.appId ?? 'app1',
    logger: logger(options.logs),
    ttlMs: TTL,
    file,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

function readDisk(file: string): { version: number; targets: Record<string, { ids: { id: string; at: number; used?: number }[] }> } {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function putFile(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

describe('ReplyIdsStore', () => {
  it('用量按需合并落盘，flush 之后文件才出现', () => {
    const file = tempFile();
    const store = makeStore(file, { now: () => 1_000_000 });
    store.rememberMessage(target, 'm1', 1_000_000);
    // 合并窗口内不落盘：消息路径上不做同步全量读写
    expect(existsSync(file)).toBe(false);
    store.flush();
    const disk = readDisk(file);
    expect(disk.version).toBe(1);
    expect(disk.targets['app1:c2c:u1']!.ids.map((item) => item.id)).toEqual(['m1']);
  });

  it('只写 still-live 的条目，未用过的用量不写', () => {
    let now = 1_000_000;
    const file = tempFile();
    const store = makeStore(file, { now: () => now });
    store.rememberMessage(target, 'old', now);
    now += TTL + 1;
    store.rememberMessage(target, 'used', now);
    store.incrementUsed(target, 'used');
    store.incrementUsed(target, 'used');
    store.flush();
    const ids = readDisk(file).targets['app1:c2c:u1']!.ids;
    expect(ids).toEqual([{ id: 'used', at: 1_000_000 + TTL + 1, used: 2 }]);
  });

  it('重启后能读回未过期的 id 与用量', () => {
    const file = tempFile();
    const first = makeStore(file, { now: () => 2_000_000 });
    first.rememberMessage(target, 'm1', 2_000_000);
    first.incrementUsed(target, 'm1');
    first.flush();

    const second = makeStore(file, { now: () => 2_000_000 + 60_000 });
    expect(second.liveMessages(target, 2_000_000 + 60_000 - TTL)).toEqual([{ id: 'm1', at: 2_000_000, used: 1 }]);
  });

  it('同一 id 重复登记保持首次时间与用量', () => {
    const file = tempFile();
    const now = 1_000_000;
    const store = makeStore(file, { now: () => now });
    store.rememberMessage(target, 'm1', now);
    store.incrementUsed(target, 'm1');
    store.rememberMessage(target, 'm1', now + 5_000);
    store.rememberMessage(target, 'm1', now);
    store.flush();
    expect(readDisk(file).targets['app1:c2c:u1']!.ids).toEqual([{ id: 'm1', at: now, used: 1 }]);
  });

  it('写前合并磁盘：同一 id 的用量取较大值，并保留别处写入的条目', () => {
    const file = tempFile();
    const now = 1_000_000;
    putFile(
      file,
      JSON.stringify({
        version: 1,
        targets: {
          'app1:c2c:u1': { ids: [{ id: 'shared', at: now, used: 3 }, { id: 'other', at: now, used: 1 }] },
        },
      }),
    );
    const store = makeStore(file, { now: () => now });
    store.incrementUsed(target, 'shared');
    store.flush();
    const ids = readDisk(file).targets['app1:c2c:u1']!.ids;
    expect(ids.find((item) => item.id === 'shared')?.used).toBe(4);
    expect(ids.find((item) => item.id === 'other')?.used).toBe(1);
  });

  it('forgetTarget 清掉该目标在当前进程里的条目', () => {
    const file = tempFile();
    const store = makeStore(file, { now: () => 1_000_000 });
    store.rememberMessage(target, 'm1', 1_000_000);
    store.forgetTarget(target);
    expect(store.liveMessages(target, 0)).toEqual([]);
  });

  it('不同 appId 写同一个文件时互不覆盖', () => {
    const file = tempFile();
    const now = 1_000_000;
    const a = makeStore(file, { appId: 'appA', now: () => now });
    a.rememberMessage(target, 'ma', now);
    a.flush();
    const b = makeStore(file, { appId: 'appB', now: () => now });
    expect(b.liveMessages(target, 0)).toEqual([]);
    b.rememberMessage(target, 'mb', now);
    b.flush();
    const disk = readDisk(file);
    expect(disk.targets['appA:c2c:u1']!.ids.map((item) => item.id)).toEqual(['ma']);
    expect(disk.targets['appB:c2c:u1']!.ids.map((item) => item.id)).toEqual(['mb']);
  });

  it('文件损坏时留下告警并按空处理，不影响后续写入', () => {
    const file = tempFile();
    putFile(file, '{not json');
    const logs: Logs = { warns: [] };
    const store = makeStore(file, { logs });
    expect(store.liveMessages(target, 0)).toEqual([]);
    expect(logs.warns.join('\n')).toContain('被动回复缓存解析失败');
    store.rememberMessage(target, 'm1', 1_000);
    store.flush();
    expect(readDisk(file).version).toBe(1);
  });

  it('liveMessages 只返回 since 之后的条目并按时间升序', () => {
    const now = 1_000_000;
    const file = tempFile();
    const store = makeStore(file, { now: () => now });
    store.rememberMessage(target, 'late', now);
    store.rememberMessage(target, 'early', now - 10_000);
    store.rememberMessage(target, 'too-old', now - TTL - 1);
    expect(store.liveMessages(target, now - TTL).map((item) => item.id)).toEqual(['early', 'late']);
  });
});

