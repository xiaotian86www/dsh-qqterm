export function errorMessage(err) {
    return err instanceof Error ? err.message : String(err);
}
export function errorText(err, limit = 300) {
    const text = errorMessage(err);
    return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}
//# sourceMappingURL=errors.js.map