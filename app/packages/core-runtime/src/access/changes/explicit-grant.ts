import { recordSelectorOf } from '../decision/selector.ts';
import type { CatalogSnapshotEntry, Cell } from '../model.ts';

/**
 * Why a Role may not hold these cells because of a capability only an explicit grant may give (`explicitGrantOnly`): its
 * cell names exact records, never the whole scope, and it is the Role's only cell. Such a right therefore cannot arrive
 * with a broad Role or a copy of one, and taking its one assignment away takes nothing else.
 */
export const explicitGrantIssue = (
  entries: readonly Pick<CatalogSnapshotEntry, 'explicitGrantOnly' | 'key'>[],
  cells: readonly Cell[],
): string | undefined => {
  const explicit = new Set(entries.flatMap(({ explicitGrantOnly, key }) => (explicitGrantOnly === true ? [key] : [])));
  const held = cells.find(({ capabilityKey }) => explicit.has(capabilityKey));
  if (held === undefined) {
    return undefined;
  }
  if (recordSelectorOf(held.selector) !== undefined) {
    return `capability ${held.capabilityKey} is granted only for the exact records its cell names, never for the whole scope`;
  }
  return cells.length === 1
    ? undefined
    : `capability ${held.capabilityKey} is granted only by a role made for it alone, without any other cell`;
};
