/** 宿主适配层的日志口；功能层通过构造参数拿到自己的日志实现。 */
export interface AdapterLogger {
  info(msg: string): void;
  warn(msg: string): void;
  debug?(msg: string): void;
}
