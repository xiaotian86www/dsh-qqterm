/**
 * 非当前会话消息的来源标注与快捷回复入口。
 *
 * 多个已获取会话的输出都回同一个 QQ 聊天：正文前标会话（短 id + 标题），
 * 正文后空一行给「回复」「状态」「差异」「切换」「停止」「归档」等行内指令链接。来源行
 * 独占一行、与正文之间空一行——不能把标记直接拼在正文前面，否则会和
 * markdown 标题、列表、代码块粘成一段。
 *
 * `回复` 把 `/to #短id -- ` 填进输入框，`差异` 看这个会话工作区的改动，`切换` 直接切走当前指针，`停止` 中止这个
 * 后台会话的生成与名下后台任务，`归档` 把这个后台会话从列表里收走。入口独占一行、
 * 正文之后空一行，位置固定好找；停止恒定给出——QQ 消息发出去就改不了，按发送那一刻
 * 的状态决定，用户点开时这个结论早就过期了；归档只在部署有 workspaceRegistry 时
 * 出现（没有对应能力时不给点了没用的入口）。
 */
import type { SessionEventLike, SessionRecord } from '../session/index.ts';
import { shortSessionId } from '../shared/utils.ts';
import { commandLink } from '../shared/inline.ts';

/** 标题在来源行里的展示上限（日志标题可能很长，来源行要保持一行） */
const TITLE_MAX = 20;

/** 取不到标题时的兜底名，避免来源行只剩一个 id */
export const UNNAMED_SESSION_TITLE = '未命名会话';

/** 标题压成单行：换行会打散来源行，markdown / 标签字符会破坏渲染 */
function cleanTitle(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/[`*_~<>"']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 标题压成单行的展示文本：净化 + 截断，空标题返回空串（由调用方决定兜底） */
function clipTitle(raw?: string): string {
  const cleaned = cleanTitle(raw ?? '');
  const chars = [...cleaned];
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX).join('')}…` : cleaned;
}

/** 来源行里的标题：净化 + 截断，空值用兜底名 */
export function sourceTitle(raw?: string): string {
  return clipTitle(raw) || UNNAMED_SESSION_TITLE;
}

/**
 * 来源行（独占一行）：`` > `#短id` · 标题 ``。
 *
 * 不带图标：图标在 §4.3 里是「哪一类信息」的标记，来源行只是署名，
 * 与状态符号 / 领域图标混在一起反而认不出哪个是结论。
 *
 * 短 id 必须包进行内代码：QQ 的 markdown 会把引用行里以 `#` 开头的内容当成
 * 标题，整行渲染成大字加粗（2026-11 实测）。加反引号后行首不再是 `#`，
 * 标题样式随之消失；`#` 仍留在可见文本里，复制出来还是 `#短id`。
 */
export function sessionSourceHeader(sessionId: string, title?: string): string {
  return `> \`#${shortSessionId(sessionId)}\` · ${sourceTitle(title)}`;
}

/**
 * 回复链接：把 `/to #短id -- ` 填进输入框（label 可按场景改，如提问用「回答」）。
 *
 * `--` 是分隔符：用户点开只需在它后面补正文，正文里有空格或 `-` 开头的词都不必再包引号。
 * `show` 只写动作，不再跟 `#短id`：id 已经在首行署名里，重复一遍只是噪音。
 */
export function sessionReplyLink(sessionId: string, label = '回复'): string {
  return commandLink(`/to #${shortSessionId(sessionId)} -- `, label);
}

/**
 * 引用链接：把 `@session:#短id ` 填进输入框，把这段会话的内容带进下一条 prompt。
 *
 * 走宿主自带的跨会话引用：消息发出去后由宿主在 pre-step 里换成
 * `## Referenced sessions` 快照。前提是部署有这个可选服务（调用方先问），
 * 缺失时链接不出现，也不退化成别的用法。
 */
export function sessionReferenceLink(sessionId: string, label = '引用'): string {
  return commandLink(`@session:#${shortSessionId(sessionId)} `, label);
}

/** 切换链接：把这个会话切回当前（后续消息发给它）；`show` 同样只写动作 */
export function sessionResumeLink(sessionId: string, label = '切换'): string {
  return commandLink(`/sessions resume #${shortSessionId(sessionId)}`, label);
}

/** 状态链接：按短 id 查看这个会话的进度、模型与上下文（/status <id>） */
export function sessionStatusLink(sessionId: string, label = '状态'): string {
  return commandLink(`/status #${shortSessionId(sessionId)}`, label);
}

/** 差异链接：按短 id 查看这个会话工作区的未提交改动（/diff #<id>） */
export function sessionDiffLink(sessionId: string, label = '差异'): string {
  return commandLink(`/diff #${shortSessionId(sessionId)}`, label);
}

/**
 * 归档链接：把这个会话移出列表与 Web 侧栏（日志保留，`/sessions unarchive` 找回）。
 *
 * 归档走 workspaceRegistry，部署没有该服务时 `/sessions archive` 按未知子命令处理，
 * 所以调用方要先问 `workspaceRegistryAvailable()` 再决定是否拼进尾部行。
 */
export function sessionArchiveLink(sessionId: string, label = '归档'): string {
  return commandLink(`/sessions archive #${shortSessionId(sessionId)}`, label);
}

/**
 * 停止链接：中止这个会话的生成与其名下的后台任务。
 *
 * 不按「此刻是否在生成」决定给不给：QQ 消息发出去就改不了，发送那一刻的状态到
 * 用户点开时早已过期，按它判断只会让入口看起来像在说谎。空闲时点开由 `/stop`
 * 自己回答「没有进行中的生成」。
 */
export function sessionStopLink(sessionId: string, label = '停止'): string {
  return commandLink(`/stop #${shortSessionId(sessionId)}`, label);
}

/**
 * 插话链接：把一条仍在排队的消息改成在下一步消费。
 *
 * 带消息 id 是为了点哪条改哪条：队列里可能还有别的入口写进来的 prompt，
 * 只按会话找「最近一条」会插错。
 */
export function sessionSteerLink(sessionId: string, messageId: string, label = '插话'): string {
  return commandLink(`/steer #${shortSessionId(sessionId)} ${messageId}`, label);
}

/** 取消链接：从 next-turn 队列里删掉这一条，不影响本轮生成 */
export function sessionUnqueueLink(sessionId: string, messageId: string, label = '取消'): string {
  return commandLink(`/unqueue #${shortSessionId(sessionId)} ${messageId}`, label);
}

/**
 * 排队回执：首行只说正在排队，空行后给可点的插话与取消入口（部署有该能力时）。
 *
 * 两个入口都只对这条消息有效：点下去走 sessionController.updateQueue，不 cancel，
 * 本轮继续跑；插话改在下一步消费，取消直接删掉。入口平铺、不进引用：动作本身
 * 已经说清，再补一行引导只是重复。
 */
export function queuedPromptReceipt(
  sessionId: string,
  title: string | undefined,
  messageId: string,
  current: boolean,
  canMutate: boolean,
): string {
  const first = current
    ? '✅ 正在排队'
    : `✅ 正在排队 · ${sessionTargetLabel(sessionId, title)}`;
  if (!canMutate) return first;
  return `${first}\n\n${sessionSteerLink(sessionId, messageId)} · ${sessionUnqueueLink(sessionId, messageId)}`;
}

/** 插话回执：当前会话只说已插话，别的会话带标题与短 id */
export function steeredPromptReceipt(
  sessionId: string,
  title: string | undefined,
  current: boolean,
): string {
  return current
    ? '✅ 已插话'
    : `✅ 已插话 · ${sessionTargetLabel(sessionId, title)}`;
}

/** 取消排队回执：当前会话只说已取消排队，别的会话带标题与短 id */
export function unqueuedPromptReceipt(
  sessionId: string,
  title: string | undefined,
  current: boolean,
): string {
  return current
    ? '✅ 已取消排队'
    : `✅ 已取消排队 · ${sessionTargetLabel(sessionId, title)}`;
}

/** 尾部链接行（正文下方独占一行）：回复 + [引用] + 状态 + 差异 + 切换 + 停止 [+ 归档] */
export function sessionLinkRow(
  sessionId: string,
  archivable = false,
  inspectable = false,
  referenceable = false,
): string {
  const links = [sessionReplyLink(sessionId)];
  if (referenceable) links.push(sessionReferenceLink(sessionId));
  if (inspectable) links.push(sessionStatusLink(sessionId));
  links.push(sessionDiffLink(sessionId));
  links.push(sessionResumeLink(sessionId), sessionStopLink(sessionId));
  if (archivable) links.push(sessionArchiveLink(sessionId));
  return links.join(' · ');
}

/**
 * 会话标签：`` 「标题」 · `#短id` ``，取不到标题时只给 id。
 *
 * 用于「对一个会话做了什么」的反馈（`/to` 的发送 / 回答 / 各种失败）：
 * 只有 id 看不出是哪个会话，只有标题在重名时又对不上列表，两样都要。
 */
export function sessionTargetLabel(sessionId: string, title?: string): string {
  const name = clipTitle(title);
  const id = `\`#${shortSessionId(sessionId)}\``;
  return name === '' ? id : `「${name}」 · ${id}`;
}

/**
 * 会话标题：优先取日志里最新一条 `session/title` 事件（内存快照，不读盘）。
 *
 * 宿主的标题生成是异步的，还没有标题时返回 undefined；调用方用兜底名。
 * 缓存记录「已扫到哪一条」：每条消息只补扫新增事件，不重复遍历长日志。
 */
interface TitleCache {
  count: number;
  /** 最近一条标题事件的下标；-1 表示还没找到 */
  index: number;
  title?: string;
}

const titleCache = new WeakMap<SessionRecord, TitleCache>();

export function sessionTitleOf(record: SessionRecord): string | undefined {
  let events: readonly SessionEventLike[] = [];
  try {
    events = record.agent.session.snapshotEvents();
  } catch {
    return undefined;
  }

  const cached = titleCache.get(record);
  if (cached !== undefined && cached.count === events.length) return cached.title;

  // 快照只追加；长度回退（重放/替换）时从头重扫
  const incremental = cached !== undefined && cached.count < events.length;
  let start = incremental ? cached.index + 1 : 0;
  let index = incremental ? cached.index : -1;
  let title = incremental ? cached.title : undefined;

  for (let i = start; i < events.length; i++) {
    const event = events[i];
    if (event?.type !== 'session/title') continue;
    const value = (event.data as { title?: unknown } | undefined)?.title;
    if (typeof value === 'string' && value.trim() !== '') {
      title = value;
      index = i;
    }
  }

  titleCache.set(record, { count: events.length, index, title });
  return title;
}

/**
 * 整段文本加来源头（不切分）；withFooter 时再加尾部链接行。
 *
 * 正文带尾部动作行，交互卡片只带来源头：卡片本身只要对方点按钮，
 * 会话的状态 / 停止入口在会话行上给。
 */
export function decorateSessionMessage(
  text: string,
  sessionId: string,
  title?: string,
  archivable = false,
  referenceable = false,
  withFooter = true,
): string {
  const body = text.trim();
  if (body === '') return '';
  const head = `${sessionSourceHeader(sessionId, title)}\n\n${body}`;
  if (!withFooter) return head;
  // 非当前会话的正文都带状态入口：收到后台会话的输出后，可顺手看它的进度与上下文
  return `${head}\n\n${sessionLinkRow(sessionId, archivable, true, referenceable)}`;
}

