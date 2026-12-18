/**
 * 行内标签工具：可点击命令（`<qqbot-cmd-input …/>`）与行内展示文本的净化、转义、截断。
 *
 * 命令、插件列表、文件链接都要拼这类标签，规则只在这里维护一份：展示文本先净化
 * （换行会打散列表，markdown 与属性字符会破坏渲染），属性值再转义。
 *
 * 这里只表达内容，不判断平台属性上限：超限标签由平台层在切分前（transport/chunker.ts）
 * 统一退成可复制原文，拼装处不需要知道平台细节。
 */

/** 行内展示净化：换行与 markdown / 属性字符会破坏标签 */
export function cleanInline(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/[`*_~<>"']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** XML 属性值转义：`&` 必须先转义，引号与尖括号会提前结束属性 */
export function attrValue(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 截断到 max 个字符（含省略号）：展示上限要能数得出来 */
export function clip(raw: string, max: number): string {
  return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}

/** 可点击命令：QQ 渲染成按钮，点一下把 `command` 填进输入框；`show` 是纯文本短标签 */
export function commandLink(command: string, show: string): string {
  const label = cleanInline(show) || cleanInline(command);
  return `<qqbot-cmd-input text="${attrValue(command)}" show="${attrValue(label)}"/>`;
}

/**
 * 可点击命令（不过净化）：`show` 是路径、id 这类必须原样显示的值。
 *
 * 净化会删掉 `_` `~` 之类字符，按钮上的值和真实值就对不上；这里只去换行再转义。
 */
export function commandLinkRaw(command: string, show: string): string {
  const label = show.replace(/[\r\n]+/g, ' ').trim() || command;
  return `<qqbot-cmd-input text="${attrValue(command)}" show="${attrValue(label)}"/>`;
}

/** 动作入口行：多个可点入口用统一分隔符连接，空项省略。 */
export function actionRow(...links: ReadonlyArray<string | undefined | false>): string {
  return links.filter((link): link is string => typeof link === 'string' && link !== '').join(' · ');
}
