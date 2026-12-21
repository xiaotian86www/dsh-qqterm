import { commandLink } from '../format/inline.ts';

export const COMMAND_PREFIXES = ['/', '／'] as const;

const TRAILING_PUNCT_RE = /[?!.,;:。，、；：！？…]+$/;

export interface CommandCandidate {
  /** 原始指令片段，保留大小写、前导空白与尾部标点，回显用 */
  raw: string;
  /** 小写、去掉首尾空白与尾部标点的指令名 */
  name: string;
  prefix: string;
}

/** 只要开头是命令前缀就返回候选，即使后面不是合法指令名（如 `/usr/local/bin`、`/今天`）也按未知指令回执。 */
export function parseCommandCandidate(content: string): CommandCandidate | undefined {
  const text = content.replace(/<@!?[^>]+>\s*/g, '').trim();
  const prefix = COMMAND_PREFIXES.find((p) => text.startsWith(p));
  if (prefix === undefined) return undefined;

  const rest = text.slice(prefix.length);
  const token = /^\s*\S+/.exec(rest)?.[0] ?? rest;
  const name = token.trim().toLowerCase().replace(TRAILING_PUNCT_RE, '');
  return { raw: token, name, prefix };
}

/** 阈值随名字长度收紧：短名字只容 1 个编辑，避免把毫不相干的词硬凑成建议。 */
export function suggestCommand(name: string, candidates: readonly string[]): string | undefined {
  const target = name.toLowerCase();
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    const distance = levenshtein(target, candidate.toLowerCase());
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }

  if (best === undefined) return undefined;
  const threshold = target.length <= 4 ? 1 : 2;
  return bestDistance <= threshold ? best : undefined;
}

/** 拒绝文案的语境：普通消息要解释「像指令但没注册」，用法页里只指向指令清单 */
export type UnknownCommandContext = 'message' | 'help';

export function buildUnknownCommandReply(
  candidate: CommandCandidate,
  suggestion: string | undefined,
  options: { context?: UnknownCommandContext } = {},
): string {
  const context = options.context ?? 'message';
  const typed = `${candidate.prefix}${candidate.raw}`;
  const lines = [`⚠️ 没有 \`${typed}\` 这个指令${candidate.prefix === '/' ? '' : '（前缀要半角 `/`）'}。`];

  if (suggestion !== undefined) {
    lines.push(`你想用的是不是 ${commandLink(`/${suggestion}`, `/${suggestion}`)}？`);
  } else if (context === 'help') {
    lines.push('全部指令见 `/help`。');
  } else {
    lines.push('如果只是普通文本，去掉开头的 `/` 再发；全部指令见 `/help`。');
  }

  return lines.join('\n');
}

export function collectCommandNames(commands: ReadonlyArray<{ name: string | string[] }>): string[] {
  const names: string[] = [];
  for (const command of commands) {
    const list = Array.isArray(command.name) ? command.name : [command.name];
    for (const name of list) names.push(name);
  }
  return names;
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let previous: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current: number[] = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      const deletion = (previous[j] ?? 0) + 1;
      const insertion = (current[j - 1] ?? 0) + 1;
      current[j] = Math.min(substitution, deletion, insertion);
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}
