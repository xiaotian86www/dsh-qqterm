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
  /** 会话功能总开关；缺省为开 */
  getSessionFeatureEnabled(): boolean;
  setSessionFeatureEnabled(enabled: boolean): void;
}
