/**
 * QQ 侧的文本处理：先把行内命令标签规整到平台能接受的样子，再交给公共切分算法。
 *
 * 切分算法在 shared/markdown-chunk.ts，与平台无关（只认文本与长度，尖括号片段一律
 * 不可切）。这里只留 QQ 专有的两件事：
 *   - fitInlineTags：切分前把平台会拒收、或整片装不下的标签退成可复制的命令原文，
 *     再把没有收尾的残片退成纯文本；切分器承诺不切开片段，这类输入必须在切分前收口；
 *   - longestInlineTag：超长日志里的最长标签长度。
 * 发送端不事后修补残片（见 transport/send.ts）。
 */
export { chunkMarkdownText, splitForLimit } from '../shared/markdown-chunk.ts';

/** QQ 行内指令标签：客户端把它渲染成按钮本身 */
const INLINE_TAG = /<qqbot-cmd-input\b[^>]*\/>/g;

/** 平台文档：命令标签的 text / show 各 100 字符，超了整条消息按「过长或异常」拒收 */
const TAG_ATTR_MAX = 100;

/** 围栏代码块 / 表格的骨架余量：标签比这更贴近上限时，整片装不下 */
const FRAME_RESERVE = 16;

/** 没有收尾的标签开头：切分器不切片段，这类输入只能在这里退成纯文本 */
const DANGLING_TAG = /<qqbot-cmd-input(?![^<]*\/>)/g;

const TEXT_ATTR = /text="([^"]*)"/;
const SHOW_ATTR = /show="([^"]*)"/;

/** 文本里最长的一条行内指令标签（超长日志用） */
export function longestInlineTag(text: string): number {
  let longest = 0;
  for (const match of text.matchAll(INLINE_TAG)) longest = Math.max(longest, match[0].length);
  return longest;
}

/** 属性里的实体还原成原文：降级后用户要能照着原文重新输入 */
function unescapeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 平台会不会判这条标签异常：缺 text，或 text / show 超过属性上限 */
function oversized(tag: string): boolean {
  const text = TEXT_ATTR.exec(tag)?.[1];
  if (text === undefined || text.length > TAG_ATTR_MAX) return true;
  const show = SHOW_ATTR.exec(tag)?.[1];
  return show !== undefined && show.length > TAG_ATTR_MAX;
}

/**
 * 这条标签能不能原样发出去。
 *
 * 除了属性上限，还要整条比一片还短：切分器不切开片段，标签本身长过上限时整片就超了。
 * 给了上限才判长度；卡片这类不分片的路径不需要。
 */
function fitsPiece(tag: string, limit: number | undefined): boolean {
  if (oversized(tag)) return false;
  return limit === undefined || tag.length <= limit - FRAME_RESERVE;
}

/** 标签退成可复制的命令原文：按钮没了，句子还读得通 */
function plainTag(tag: string): string {
  const text = TEXT_ATTR.exec(tag)?.[1];
  return text === undefined ? '' : '`' + unescapeAttr(text) + '`';
}

/**
 * 切分前规整行内标签：把平台会拒收、或整片装不下的标签改成可复制的命令原文，
 * 再把没有 `/>` 收尾的残片退成纯文本（只去掉开头的 `<`，内容一个字不丢）。
 *
 * 只在分片之前跑：拼装处不判断属性上限（见 shared/inline.ts），
 * 切分处不切开片段（见 shared/markdown-chunk.ts），两类边界都在这里收口。
 */
export function fitInlineTags(body: string, limit?: number): string {
  const sized = body.replace(INLINE_TAG, (tag) => (fitsPiece(tag, limit) ? tag : plainTag(tag)));
  // 半截标签会被 QQ 当成没写完的属性、整段按字面渲染：退回纯文本，别留给发送端补救
  return sized.replace(DANGLING_TAG, 'qqbot-cmd-input');
}

