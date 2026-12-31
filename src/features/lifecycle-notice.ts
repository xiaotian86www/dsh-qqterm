/** 插件自身的启停通知：退出后 QQ 不再有回复，退出这件事要在断开前告诉用户。 */
export type LifecycleNotice = 'started' | 'stopped';

export function renderLifecycleNotice(notice: LifecycleNotice): string {
  return notice === 'started' ? '👋 欢迎使用 qqterm' : '👋 qqterm 先休息了，回头见';
}
