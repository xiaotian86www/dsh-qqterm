/** 宿主定时任务管理端口：任务存储、计时与投递归宿主，这里只做管理动作。 */

export type ScheduleTaskStatus = 'active' | 'paused' | 'ended';

export type ScheduleTargetKind = 'session' | 'new_once' | 'new';

export interface ScheduleTaskInfo {
  id: string;
  title: string;
  status: ScheduleTaskStatus;
  targetKind: ScheduleTargetKind;
  /** 下次发生时刻（活动任务）或最终时刻（暂停/结束），RFC3339 UTC 字符串 */
  scheduledAt?: string;
  executionActive?: boolean;
  updatedAt?: string;
  lastDeliveryAt?: string;
}

export type ScheduleFailureReason = 'not-found' | 'ambiguous' | 'too-short' | 'conflict' | 'pending' | 'archived' | 'invalid' | 'failed';

export type ScheduleFindResult =
  | { ok: true; task: ScheduleTaskInfo }
  | { ok: false; reason: 'not-found' | 'ambiguous' | 'too-short' | 'failed' };

export type ScheduleActionResult =
  | { ok: true }
  | { ok: false; reason: ScheduleFailureReason };

export type ScheduleClearResult =
  | { ok: true; deleted: number }
  | { ok: false; reason: ScheduleFailureReason };

export interface SchedulePort {
  /** 全量任务，按宿主顺序；每次现读，不缓存。 */
  list(): Promise<ScheduleTaskInfo[]>;
  /** 把用户输入的任务短 id（可缩写）解析成任务；附带最新快照供乐观并发使用。 */
  find(rawId: string): Promise<ScheduleFindResult>;
  setActive(id: string, active: boolean, expectedUpdatedAt: string | null): Promise<ScheduleActionResult>;
  run(id: string): Promise<ScheduleActionResult>;
  remove(id: string, expectedUpdatedAt: string | null): Promise<ScheduleActionResult>;
  clearEnded(): Promise<ScheduleClearResult>;
}
