/**
 * Loader entry 快照：热重载与插件安装共用「操作前后各拍一次 fiber uid」的判定，
 * 两份实现漂移会让补发通知时有时无（结果发不出去或重复发）。
 */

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

/** 当前各 entry 的 fiber uid；拿不到 loader 返回 undefined。Cordis 分配数字 uid（dispose 后为 null），fiber 在跑才有值。 */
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

/** 被替换的 entry：uid 变了或整个消失了；两边有一边读不到时返回 undefined */
export function changedEntries(
  before: Map<string, EntryUid> | undefined,
  after: Map<string, EntryUid> | undefined,
): string[] | undefined {
  if (before === undefined || after === undefined) return undefined;
  const changed: string[] = [];
  for (const [id, uid] of after) {
    const previous = before.get(id);
    if (previous !== undefined && previous !== uid) changed.push(id);
  }
  for (const id of before.keys()) {
    if (!after.has(id)) changed.push(id);
  }
  return changed;
}

/** 指定 entry 有没有被换掉：true=换了，false=还在，undefined=判不出来 */
export function entryReplaced(
  before: Map<string, EntryUid> | undefined,
  after: Map<string, EntryUid> | undefined,
  id: string,
): boolean | undefined {
  if (before === undefined || after === undefined) return undefined;
  return before.get(id) !== after.get(id);
}
