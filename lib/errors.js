/** 插件共同使用的错误文本：日志写完整消息，需要限长时再截断。 */
export function errorMessage(err) {
    return err instanceof Error ? err.message : String(err);
}
//# sourceMappingURL=errors.js.map