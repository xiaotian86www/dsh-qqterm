/** 读可选服务：唯一入口是 ctx.get，使用时现查，不缓存结果。 */
export function optionalService(ctxLike, name) {
    return ctxLike.get(name);
}
//# sourceMappingURL=optional-service.js.map