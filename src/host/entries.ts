/** Loader entry 快照：插件安装用「操作前后各拍一次 fiber uid」判定是否换掉了自身。 */

/** fiber 的唯一编号；fiber 已停则为 null。 */
export type EntryUid = string | number;

/** loader 条目：`entries()` 直接给 Entry 对象，id 在 `options.id` 上 */
export interface LoaderEntryLike {
  options?: { id?: string; name?: string };
  fiber?: { uid?: EntryUid | null };
}

export interface LoaderLike {
  entries(): Iterable<LoaderEntryLike>;
}

/** 拿不到 loader 返回 undefined；Cordis 分配数字 uid（dispose 后为 null），fiber 在跑才有值。 */
export function entryUids(loader: LoaderLike | undefined): Map<string, EntryUid> | undefined {
  if (loader === undefined) return undefined;
  try {
    const uids = new Map<string, EntryUid>();
    for (const entry of loader.entries()) {
      const id = entry.options?.id;
      const uid = entry.fiber?.uid;
      if (typeof id !== 'string') continue;
      if (typeof uid === 'number' || typeof uid === 'string') uids.set(id, uid);
    }
    // 一个都读不到说明形状又变了，别拿空表冒充「没有变更」
    return uids.size === 0 ? undefined : uids;
  } catch {
    // loader 在重载期间可能已经失效，判不出就交给调用方兜底
    return undefined;
  }
}

export function entryReplaced(
  before: Map<string, EntryUid> | undefined,
  after: Map<string, EntryUid> | undefined,
  id: string,
): boolean | undefined {
  if (before === undefined || after === undefined) return undefined;
  return before.get(id) !== after.get(id);
}
