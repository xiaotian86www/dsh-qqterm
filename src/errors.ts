export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function errorText(err: unknown, limit = 300): string {
  const text = errorMessage(err);
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}
