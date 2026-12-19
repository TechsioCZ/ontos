import { Result } from 'effect';
import { expect, it } from 'effect-rstest';

import { adoptedCellsOf } from '../../src/access/changes/adopted-cells.ts';
import type { AdoptedCellsRequest } from '../../src/access/changes/adopted-cells.ts';
import type { CatalogSnapshotEntry, Cell } from '../../src/access/model.ts';
import { cell, changeItem, entry, roleState } from './access-changes-fixtures.ts';

const SPLIT_KEY = 'test.search.draft.save';

const entryOf = (capabilityKey: string, selectors: readonly string[], splitFrom: string): CatalogSnapshotEntry =>
  entry({ key: capabilityKey, lineage: { splitFrom }, selectors });

const requestOf = (catalogEntry: CatalogSnapshotEntry, cells: readonly Cell[]): AdoptedCellsRequest => ({
  entry: catalogEntry,
  history: [],
  item: changeItem({ capabilityKey: catalogEntry.key, kind: 'split', lineageFrom: [SPLIT_KEY] }),
  role: roleState({ cells }),
});

/** Nothing declared in the release is ever reached: a split carries only the cells the role already holds. */
const declaredNever = () => Result.fail('the split declared cells of its own' as const);

it("carries a role's scope-wide cell of a split key into both halves, record-scoped or not (#1771)", () => {
  const held = cell(SPLIT_KEY);
  const storefrontEntry = entryOf('test.search.storefront-draft.save', ['all'], SPLIT_KEY);
  const tenantEntry = entryOf('test.search.tenant-draft.save', [], SPLIT_KEY);

  // The record-scoped half keeps the role's scope-wide cell on the successor key.
  expect(adoptedCellsOf(requestOf(storefrontEntry, [held]), declaredNever)).toEqual(
    Result.succeed([{ ...held, capabilityKey: 'test.search.storefront-draft.save' }]),
  );

  // The scope-wide half carries the very same cell, record scope untouched.
  expect(adoptedCellsOf(requestOf(tenantEntry, [held]), declaredNever)).toEqual(
    Result.succeed([{ ...held, capabilityKey: 'test.search.tenant-draft.save' }]),
  );

  // A role that holds nothing on the predecessor gains nothing: adopting never widens silently.
  expect(adoptedCellsOf(requestOf(storefrontEntry, []), declaredNever)).toEqual(Result.succeed([]));
  expect(adoptedCellsOf(requestOf(tenantEntry, []), declaredNever)).toEqual(Result.succeed([]));
});
