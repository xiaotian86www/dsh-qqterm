/** 插件共同使用的错误文本：日志写完整消息，需要限长时再截断。 */
export function errorMessage(err) {
    return err instanceof Error ? err.message : String(err);
}
/** 错误消息截断：状态文件只留够排障的一行，不落整个堆栈。 */
export function errorText(err, limit = 300) {
    const text = errorMessage(err);
    return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}
//# sourceMappingURL=errors.js.map