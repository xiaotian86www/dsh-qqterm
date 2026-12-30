/** /sessions 与 /plugins 共用的分页：切片、越界提示与页脚必须一致，否则同一套页码在不同列表里表现不同 */
import { commandLink } from '../format/inline.ts';

export const PAGE_SIZE = 10;

/** 空列表也算 1 页 */
export function pageCount(total: number, pageSize = PAGE_SIZE): number {
  const size = Math.max(1, Math.floor(pageSize));
  return Math.max(1, Math.ceil(total / size));
}

/** 越界时夹回 1..pages；要先提示越界的调用方自己判 page */
export function pageSlice<T>(
  items: readonly T[],
  page: number,
  pageSize = PAGE_SIZE,
): { page: number; pages: number; shown: T[] } {
  const size = Math.max(1, Math.floor(pageSize));
  const pages = pageCount(items.length, size);
  const current = Math.min(Math.max(page, 1), pages);
  const start = (current - 1) * size;
  return { page: current, pages, shown: items.slice(start, start + size) };
}

/** command 接收页码返回整条命令，提示里的「回到第 1 页」也走它，保证指向同一条命令 */
export function pageOutOfRange(page: number, pages: number, command: (page: number) => string): string {
  return `⚠️ 第 ${page} 页没有内容（共 ${pages} 页） · ${commandLink(command(1), '回到第 1 页')}`;
}

export function pageLinks(page: number, pages: number, command: (page: number) => string): string[] {
  if (pages <= 1) return [];
  const links: string[] = [];
  if (page > 1) links.push(commandLink(command(page - 1), '上一页'));
  links.push(`第 ${page}/${pages} 页`);
  if (page < pages) links.push(commandLink(command(page + 1), '下一页'));
  return links;
}
