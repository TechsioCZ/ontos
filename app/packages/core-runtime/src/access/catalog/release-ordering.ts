import type { CatalogSnapshotEntry } from '../model.ts';

/*
 * Declared lineage across releases (D3): a successor names the capabilities it takes over (`renamedFrom`,
 * `splitFrom`), so a capability it no longer declares is retired along that lineage instead of silently dropped.
 */

/** The capability keys a candidate takes over through its own declared lineage. */
const claimedByLineage = (entries: readonly CatalogSnapshotEntry[]): ReadonlySet<string> => {
  const claimed = new Set<string>();
  for (const { lineage } of entries) {
    for (const key of lineage?.renamedFrom ?? []) {
      claimed.add(key);
    }
    if (lineage?.splitFrom !== undefined) {
      claimed.add(lineage.splitFrom);
    }
  }
  return claimed;
};

/**
 * The capabilities a release retired through declared lineage: claimed by a successor's `renamedFrom` or `splitFrom`
 * and declared by none of the entries. A Role keeps their cells (a release follow never removes a cell), and those
 * cells are inert: never projected and never granted, because no running code presents their declaration.
 */
export const retiredByLineage = (entries: readonly CatalogSnapshotEntry[]): ReadonlySet<string> => {
  const declared = new Set<string>(entries.map(({ key }) => key));
  return new Set([...claimedByLineage(entries)].filter((key) => !declared.has(key)));
};
