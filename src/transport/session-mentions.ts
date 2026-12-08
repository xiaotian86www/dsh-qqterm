/**
 * `@session:#短id` 的翻译层：把用户手打的会话引用换成宿主的跨会话引用 mention。
 *
 * 只翻译文本，不做判定：能解析成完整会话 id 就换成宿主给的 mention，解析不到
 * （服务缺失、短 id 不存在、超出候选范围）就原样留着——它只是普通文本。引用自己、
 * 超过上限、目标已归档、快照超预算都交给宿主在 pre-step 里判，失败轮次照常出重试卡。
 * 一个事实只有一处判定。
 *
 * 语法 `@session:#<短id>`：`@` 是引导符，`session` 是命名空间（以后加别的种类
 * 不必改语法），`#` 强调后面是会话 id。`@` 前面不能紧跟字母、数字或 `@`，
 * 邮箱那样的 `a@session:#x` 因此不会被误认。
 */
import { shortSessionId } from '../shared/index.ts';

/** 宿主 `remoteExportCandidates` 里用得上的两个字段 */
export interface SessionMentionCandidate {
  sessionId: string;
  mention: string;
}

/**
 * `ctx.sessionReferenceResolver` 的最小契约（可选服务）。
 *
 * 只用「列候选 + 拿 mention」，改写走 {@link applySessionMentions}；预算是宿主的
 * 事，所以这里不传 contextWindow 之类的参数。服务缺失时整条能力关闭，不解释。
 */
export interface SessionReferenceResolverLike {
  remoteExportCandidates(
    agent: unknown,
    query: string,
    signal: AbortSignal,
  ): Promise<readonly SessionMentionCandidate[]>;
}

const SESSION_MENTION = /(?<![\w@])@session:#([\w-]{4,64})/g;

/** 文本里出现过的会话引用（去重、按出现顺序）；空数组表示不必再查服务 */
export function collectSessionRefIds(text: string): string[] {
  if (!text.includes('@session:#')) return [];
  const ids: string[] = [];
  for (const match of text.matchAll(SESSION_MENTION)) {
    const id = match[1];
    if (id !== undefined && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** 短 id 与完整 id 都进表：用户从列表复制的是短 id，从日志里抄的可能是完整 id */
export function sessionMentionMap(
  candidates: readonly SessionMentionCandidate[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const candidate of candidates) {
    if (typeof candidate.mention !== 'string' || candidate.mention === '') continue;
    map.set(candidate.sessionId, candidate.mention);
    map.set(shortSessionId(candidate.sessionId), candidate.mention);
  }
  return map;
}

/** 能解析的引用换成 mention，解析不到的保持原样（引用块里的同样处理） */
export function applySessionMentions(
  text: string,
  mentions: ReadonlyMap<string, string>,
): string {
  if (mentions.size === 0) return text;
  return text.replace(SESSION_MENTION, (whole: string, id: string) => mentions.get(id) ?? whole);
}
