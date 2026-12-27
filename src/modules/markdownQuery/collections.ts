export interface SearchCollection {
  id: number;
  key: string;
  name?: string;
  parentKey?: string | false;
  parentID?: number | false;
}

/** Use the same slash paths for listing and for resolving search filters.
 * Support library APIs that expose only the numerical parent ID. */
export function collectionPaths(collections: SearchCollection[]) {
  const byKey = new Map(collections.map((col) => [col.key, col]));
  const byID = new Map(collections.map((col) => [col.id, col]));
  return (col: SearchCollection): string => {
    const names: string[] = [];
    const seen = new Set<number>();
    let current: SearchCollection | undefined = col;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      names.push(current.name ?? "");
      current =
        (current.parentKey ? byKey.get(current.parentKey) : undefined) ??
        (current.parentID ? byID.get(current.parentID) : undefined);
    }
    return names.reverse().join("/");
  };
}
