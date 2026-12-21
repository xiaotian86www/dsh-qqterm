/** 可选服务唯一入口：每次用时现查，不缓存——提供方可能晚于插件活动。 */
export function optionalService<T>(ctxLike: unknown, name: string): T | undefined {
  return (ctxLike as { get(serviceName: string): unknown }).get(name) as T | undefined;
}
