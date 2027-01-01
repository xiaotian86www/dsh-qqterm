import { randomUUID } from 'node:crypto';

/** 短 id 的格式与匹配规则由宿主层决定：领域前缀加 8 位小写十六进制，用户可输入至少 4 位的唯一前缀。 */
export type ShortIdArea = 'session' | 'workspace' | 'schedule';

const PREFIX: Record<ShortIdArea, string> = {
  session: 's:',
  workspace: 'w:',
  schedule: 't:',
};

export const SHORT_ID_LENGTH = 8;
export const SHORT_ID_MIN_LENGTH = 4;
const REFERENCE_MAX_LENGTH = 64;

export function shortIdPrefix(area: ShortIdArea): string {
  return PREFIX[area];
}

export function shortIdHasPrefix(area: ShortIdArea, raw: string): boolean {
  return raw.trim().toLowerCase().startsWith(PREFIX[area]);
}

/** 去掉可选的领域前缀后的匹配键；不校验长度与唯一性。 */
export function shortIdKey(area: ShortIdArea, raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower.startsWith(PREFIX[area]) ? lower.slice(PREFIX[area].length) : lower;
}

/** 把领域内的一段标识转成短 id；来源 token 已由宿主适配层去掉宿主自己的格式。 */
export function formatShortId(area: ShortIdArea, token: string): string {
  return `${PREFIX[area]}${token.trim().toLowerCase().slice(0, SHORT_ID_LENGTH)}`;
}

export function mintShortId(area: ShortIdArea): string {
  return `${PREFIX[area]}${randomUUID().slice(0, SHORT_ID_LENGTH)}`;
}

export type ShortIdResolution =
  | { ok: true; id: string }
  | {
    ok: false;
    reason: 'empty' | 'numeric' | 'too-short' | 'not-found' | 'ambiguous';
    input: string;
    count?: number;
    matches?: string[];
  };

/** 在调用方给出的候选短 id 中解析用户输入；不访问宿主，也不产生新的短 id。 */
export function resolveShortId(
  area: ShortIdArea,
  candidates: readonly string[],
  raw: string,
): ShortIdResolution {
  const input = raw.trim();
  const key = shortIdKey(area, input);
  if (key === '') return { ok: false, reason: 'empty', input };
  if (area === 'workspace' && !shortIdHasPrefix(area, input)) {
    return { ok: false, reason: 'not-found', input };
  }
  if (key.length < SHORT_ID_MIN_LENGTH) {
    const reason = area === 'session' && /^\d+$/.test(key) ? 'numeric' : 'too-short';
    return { ok: false, reason, input };
  }
  const exact = candidates.filter((candidate) => shortIdKey(area, candidate) === key);
  if (exact.length > 1) return { ok: false, reason: 'ambiguous', input, count: exact.length, matches: exact };
  if (exact.length === 1) return { ok: true, id: exact[0]! };
  const matches = candidates.filter((candidate) => shortIdKey(area, candidate).startsWith(key));
  if (matches.length === 0) return { ok: false, reason: 'not-found', input };
  if (matches.length > 1) return { ok: false, reason: 'ambiguous', input, count: matches.length, matches };
  return { ok: true, id: matches[0]! };
}

/** 用户输入足够形成一个新的会话目标时返回短 id 候选；不检查候选是否存在。 */
export function shortIdCandidate(area: ShortIdArea, raw: string): string | undefined {
  const key = shortIdKey(area, raw);
  return key.length >= SHORT_ID_MIN_LENGTH ? `${shortIdPrefix(area)}${key}` : undefined;
}

function referencePattern(area: ShortIdArea): RegExp {
  const prefix = PREFIX[area].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w@])@${prefix}([\\w-]{${SHORT_ID_MIN_LENGTH},${REFERENCE_MAX_LENGTH}})`, 'g');
}

/** 从正文中取出 `@<领域短 id>` 形式的引用，按出现顺序去重。 */
export function extractShortIdReferences(area: ShortIdArea, text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(referencePattern(area))) {
    const id = match[1] === undefined ? undefined : `${PREFIX[area]}${match[1]}`;
    if (id !== undefined && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** 只替换 replacer 认识的引用；不认识的引用原样保留。 */
export function replaceShortIdReferences(
  area: ShortIdArea,
  text: string,
  replacer: (id: string) => string | undefined,
): string {
  return text.replace(referencePattern(area), (whole: string, body: string) => {
    return replacer(`${PREFIX[area]}${body}`) ?? whole;
  });
}
