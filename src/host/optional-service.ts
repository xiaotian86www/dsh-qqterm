/** 读可选服务：唯一入口是 ctx.get，使用时现查，不缓存结果。 */
export function optionalService<T>(ctxLike: unknown, name: string): T | undefined {
  return (ctxLike as { get(serviceName: string): unknown }).get(name) as T | undefined;
}
