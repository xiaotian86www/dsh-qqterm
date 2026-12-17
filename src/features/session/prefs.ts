/**
 * 会话偏好端口：功能层只按业务语义读写这些字段，合并、墓碑、落盘与损坏恢复由持久层实现。
 */
export interface SessionPrefs {
  getSessionId(sessionKey: string): string | undefined;
  setSessionId(sessionKey: string, sessionId: string): void;
  clearSessionId(sessionKey: string): boolean;
  sessionIdEntries(): Array<[string, string]>;
  getDirectory(sessionKey: string): string | undefined;
  setDirectory(sessionKey: string, directory: string): void;
  getTarget(sessionKey: string): string | undefined;
  setTarget(sessionKey: string, targetId: string): void;
  getWorkspacePins(): string[];
  setWorkspacePinned(workspaceId: string, pinned: boolean): void;
}