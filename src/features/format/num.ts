/** 千分位（固定 en-US，避免不同环境的本地化分隔符不一致） */
export function num(n: number): string {
  return n.toLocaleString('en-US');
}
