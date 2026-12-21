/** 可选服务唯一入口：每次用时现查，不缓存——提供方可能晚于插件活动。 */
export function optionalService(ctxLike, name) {
    return ctxLike.get(name);
}
//# sourceMappingURL=optional-service.js.map