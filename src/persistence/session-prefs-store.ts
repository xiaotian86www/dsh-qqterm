/**
 * 会话偏好文件：~/.dsh-qqterm/model-prefs.json（全局共享，多实例/多进程共存）。
 *
 * 写前重读磁盘保留其他写者的条目，内存覆盖同 key；显式删除留墓碑压住旧值，
 * 损坏文件先备份一次再按空处理，避免覆盖掉还能人工恢复的映射。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { errorMessage } from '../errors.ts';
import type { SessionPrefs } from '../features/index.ts';
import { writeJsonAtomic } from './atomic-json.ts';
import type { Logger } from '../types.ts';

interface PrefsFile {
  sessionIds: Record<string, string>;
  dirs: Record<string, string>;
  targets: Record<string, string>;
  workspacePins: string[];
  sessionFeatureEnabled?: boolean;
}

interface Tombstones {
  sessionIds: Set<string>;
  targets: Set<string>;
  workspacePins: Set<string>;
}

export interface SessionPrefsStoreOptions {
  path: string;
  logger?: Logger;
  debug?: boolean;
  debugLog?: (msg: string) => void;
  onError?: (msg: string) => void;
}

export class SessionPrefsStore implements SessionPrefs {
  private sessionIds = new Map<string, string>();
  private dirs = new Map<string, string>();
  private targets = new Map<string, string>();
  private workspacePins: string[] = [];
  private sessionFeatureEnabled = true;
  private sessionFeatureEnabledDirty = false;
  private deleted: Tombstones = {
    sessionIds: new Set(),
    targets: new Set(),
    workspacePins: new Set(),
  };
  private readonly prefsPath: string;
  private readonly debugLog?: (msg: string) => void;
  private readonly onError?: (msg: string) => void;

  constructor(options: SessionPrefsStoreOptions) {
    this.prefsPath = options.path;
    this.debugLog = options.debugLog ?? (options.debug && options.logger ? (msg) => options.logger!.debug(msg) : undefined);
    this.onError = options.onError ?? (options.logger ? (msg) => options.logger!.warn(`qqterm: ${msg}`) : undefined);
    this.load();
  }

  getSessionId(sessionKey: string): string | undefined {
    return this.sessionIds.get(sessionKey);
  }

  setSessionId(sessionKey: string, sessionId: string): void {
    this.sessionIds.set(sessionKey, sessionId);
    this.deleted.sessionIds.delete(sessionKey);
    this.write();
  }

  clearSessionId(sessionKey: string): boolean {
    const deleted = this.sessionIds.delete(sessionKey);
    if (deleted) {
      this.deleted.sessionIds.add(sessionKey);
      this.write();
    }
    return deleted;
  }

  sessionIdEntries(): Array<[string, string]> {
    return [...this.sessionIds.entries()];
  }

  getDirectory(sessionKey: string): string | undefined {
    return this.dirs.get(sessionKey);
  }

  setDirectory(sessionKey: string, directory: string): void {
    if (this.dirs.get(sessionKey) === directory) return;
    this.dirs.set(sessionKey, directory);
    this.write();
  }

  getWorkspacePins(): string[] {
    return [...this.workspacePins];
  }

  setWorkspacePinned(workspaceId: string, pinned: boolean): void {
    const index = this.workspacePins.indexOf(workspaceId);
    if (pinned) {
      if (index === 0) return;
      this.workspacePins = [workspaceId, ...this.workspacePins.filter((id) => id !== workspaceId)];
      this.deleted.workspacePins.delete(workspaceId);
      this.write();
      return;
    }
    if (index === -1) return;
    this.workspacePins = this.workspacePins.filter((id) => id !== workspaceId);
    this.deleted.workspacePins.add(workspaceId);
    this.write();
  }

  getTarget(sessionKey: string): string | undefined {
    return this.targets.get(sessionKey);
  }

  setTarget(sessionKey: string, targetId: string): void {
    if (this.targets.get(sessionKey) === targetId) return;
    this.targets.set(sessionKey, targetId);
    this.deleted.targets.delete(sessionKey);
    this.write();
  }

  getSessionFeatureEnabled(): boolean {
    return this.sessionFeatureEnabled;
  }

  setSessionFeatureEnabled(enabled: boolean): void {
    this.sessionFeatureEnabled = enabled;
    this.sessionFeatureEnabledDirty = true;
    this.write();
  }

  private load(): void {
    try {
      if (!existsSync(this.prefsPath)) return;
      const content = readFileSync(this.prefsPath, 'utf8');
      const data = JSON.parse(content) as PrefsFile;
      if (data.sessionIds && typeof data.sessionIds === 'object') {
        for (const [key, sessionId] of Object.entries(data.sessionIds)) {
          if (typeof sessionId === 'string' && sessionId) this.sessionIds.set(key, sessionId);
        }
      }
      if (data.dirs && typeof data.dirs === 'object') {
        for (const [key, directory] of Object.entries(data.dirs)) {
          if (typeof directory === 'string' && directory) this.dirs.set(key, directory);
        }
      }
      if (Array.isArray(data.workspacePins)) {
        this.workspacePins = data.workspacePins.filter((id): id is string => typeof id === 'string' && id !== '');
      }
      if (data.targets && typeof data.targets === 'object') {
        for (const [key, targetId] of Object.entries(data.targets)) {
          if (typeof targetId === 'string' && targetId) this.targets.set(key, targetId);
        }
      }
      if (typeof data.sessionFeatureEnabled === 'boolean') {
        this.sessionFeatureEnabled = data.sessionFeatureEnabled;
      }
    } catch (err) {
      const msg = `loadPrefs failed: ${errorMessage(err)}`;
      this.onError?.(msg);
      this.debugLog?.(msg);
    }
  }

  private readDiskState(): PrefsFile | null {
    if (!existsSync(this.prefsPath)) return null;
    let raw: string;
    try {
      raw = readFileSync(this.prefsPath, 'utf8');
    } catch {
      return null;
    }
    try {
      const data = JSON.parse(raw) as PrefsFile;
      if (typeof data !== 'object' || data === null) throw new Error('not an object');
      return data;
    } catch {
      this.backupCorrupted(raw);
      return null;
    }
  }

  private corruptedBackedUp = false;
  private backupCorrupted(raw: string): void {
    if (this.corruptedBackedUp) return;
    this.corruptedBackedUp = true;
    const backupPath = `${this.prefsPath}.corrupted.${Date.now()}`;
    try {
      writeFileSync(backupPath, raw, 'utf8');
      this.onError?.(`model-prefs.json 损坏，已备份原文件到 ${backupPath}（会话映射可能丢失，可从备份人工恢复）`);
    } catch (err) {
      this.onError?.(`model-prefs.json 损坏且备份失败: ${errorMessage(err)}`);
    }
  }

  private mergeDisk(disk: PrefsFile | null): PrefsFile {
    const pick = <T>(mem: Map<string, T>, diskMap: Record<string, T> | undefined, tomb?: Set<string>): Record<string, T> => {
      const out = Object.fromEntries(mem.entries());
      if (diskMap && typeof diskMap === 'object') {
        for (const [key, value] of Object.entries(diskMap)) {
          if (key in out || tomb?.has(key)) continue;
          out[key] = value;
        }
      }
      return out;
    };
    const workspacePins = [...this.workspacePins];
    for (const id of disk?.workspacePins ?? []) {
      if (typeof id === 'string' && !workspacePins.includes(id) && !this.deleted.workspacePins.has(id)) {
        workspacePins.push(id);
      }
    }
    return {
      sessionIds: pick(this.sessionIds, disk?.sessionIds, this.deleted.sessionIds),
      dirs: pick(this.dirs, disk?.dirs),
      targets: pick(this.targets, disk?.targets, this.deleted.targets),
      workspacePins,
      sessionFeatureEnabled: this.sessionFeatureEnabledDirty
        ? this.sessionFeatureEnabled
        : (typeof disk?.sessionFeatureEnabled === 'boolean' ? disk.sessionFeatureEnabled : this.sessionFeatureEnabled),
    };
  }

  private write(): void {
    try {
      const data = this.mergeDisk(this.readDiskState());
      writeJsonAtomic(this.prefsPath, data, true);
    } catch (err) {
      const msg = `writePrefs failed: ${errorMessage(err)}`;
      this.onError?.(msg);
      this.debugLog?.(msg);
    }
  }
}
