/**
 * 网关 RESUME 票据必须落盘：SDK 只存内存，fiber 被替换后重载窗口内到达的事件无法补发；
 * 写入不节流（saveThrottleMs: 0），否则已处理事件可能因 seq 未写盘而被重放。
 */
import { FileKVStore, kvSessionPersistence } from '@tencent-connect/qqbot-nodejs';

export interface GatewaySession {
  readonly persistence: ReturnType<typeof kvSessionPersistence>;
  flush(): void;
}

export function createGatewaySession(appId: string, dir: string): GatewaySession {
  const store = new FileKVStore({
    dir,
    fileName: 'session.json',
    saveThrottleMs: 0,
  });
  return {
    persistence: kvSessionPersistence({ store, accountId: appId }),
    flush: () => store.flush(),
  };
}
