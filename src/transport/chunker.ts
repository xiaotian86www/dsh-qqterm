// QQ 专有降级必须在切分前完成：切分器不切开行内片段，无法在那里再改写。

const INLINE_TAG = /<qqbot-cmd-input\b[^>]*\/>/g;

/** 平台文档：命令标签的 text / show 各 100 字符，超了整条消息按「过长或异常」拒收 */
const TAG_ATTR_MAX = 100;

/** 给围栏 / 表格骨架预留的余量：贴近上限的行内标签宁可先降级，免得骨架挤不下而被迫拆开。 */
const FRAME_RESERVE = 16;

const DANGLING_TAG = /<qqbot-cmd-input(?![^<]*\/>)/g;

const TEXT_ATTR = /text="([^"]*)"/;
const SHOW_ATTR = /show="([^"]*)"/;

export function longestInlineTag(text: string): number {
  let longest = 0;
  for (const match of text.matchAll(INLINE_TAG)) longest = Math.max(longest, match[0].length);
  return longest;
}

function unescapeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/%(25|24)/g, (_, code: string) => (code === '25' ? '%' : '$'));
}

function oversized(tag: string): boolean {
  const text = TEXT_ATTR.exec(tag)?.[1];
  if (text === undefined || text.length > TAG_ATTR_MAX) return true;
  const show = SHOW_ATTR.exec(tag)?.[1];
  return show !== undefined && show.length > TAG_ATTR_MAX;
}

function fitsPiece(tag: string, limit: number | undefined): boolean {
  if (oversized(tag)) return false;
  return limit === undefined || tag.length <= limit - FRAME_RESERVE;
}

function plainTag(tag: string): string {
  const text = TEXT_ATTR.exec(tag)?.[1];
  return text === undefined ? '' : '`' + unescapeAttr(text) + '`';
}

export function fitInlineTags(body: string, limit?: number): string {
  const sized = body.replace(INLINE_TAG, (tag) => (fitsPiece(tag, limit) ? tag : plainTag(tag)));
  return sized.replace(DANGLING_TAG, 'qqbot-cmd-input');
}
