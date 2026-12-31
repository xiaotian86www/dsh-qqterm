
export function cleanInline(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/[`*_~<>"']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function attrValue(raw: string): string {
  return raw
    .replace(/%/g, '%25')
    .replace(/\$/g, '%24')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function clip(raw: string, max: number): string {
  return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}

/** 可点击命令：QQ 渲染成按钮，点击把 command 填进输入框；show 是纯文本短标签 */
export function commandLink(command: string, show: string): string {
  const label = cleanInline(show) || cleanInline(command);
  return `<qqbot-cmd-input text="${attrValue(command)}" show="${attrValue(label)}"/>`;
}

/**
 * 可点击命令（不过净化）：show 是路径、id 这类必须原样显示的值。
 * 净化会删掉 `_`、`~` 等字符，按钮显示就和真实值对不上；这里只去换行再转义。
 */
export function commandLinkRaw(command: string, show: string): string {
  const label = show.replace(/[\r\n]+/g, ' ').trim() || command;
  return `<qqbot-cmd-input text="${attrValue(command)}" show="${attrValue(label)}"/>`;
}

export function actionRow(...links: ReadonlyArray<string | undefined | false>): string {
  return links.filter((link): link is string => typeof link === 'string' && link !== '').join(' · ');
}
