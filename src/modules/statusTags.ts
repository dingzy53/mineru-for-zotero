/** MinerU status tags written to parsed attachments. */
export const STATUS_TAGS = {
  processing: "MinerU: Processing ⏳",
  precise: "MinerU: Precise ✅",
  lite: "MinerU: Lite ✅",
  failed: "MinerU: Failed ❌",
} as const;

export type StatusTag = keyof typeof STATUS_TAGS;

/** Apply an explicit tag refresh without changing layout or user tags. */
export function refreshStatusTag(
  item: Pick<Zotero.Item, "getTags" | "addTag" | "removeTag">,
  status: StatusTag | undefined,
  enabled: boolean,
): boolean {
  const managed = new Set<string>(Object.values(STATUS_TAGS));
  const desired = enabled && status ? STATUS_TAGS[status] : undefined;
  const tags = item.getTags().map((t) => t.tag);
  let changed = false;
  for (const tag of tags) {
    if (managed.has(tag) && tag !== desired) {
      item.removeTag(tag);
      changed = true;
    }
  }
  if (desired && !tags.includes(desired)) {
    item.addTag(desired, 1);
    changed = true;
  }
  return changed;
}
