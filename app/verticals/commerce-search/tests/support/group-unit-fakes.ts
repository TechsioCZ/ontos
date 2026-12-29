import { PublicCategoryChangesRowSchema } from '@app/catalog-selection-contracts/public-category-documents';
import { Effect, Option, Schema } from 'effect';

import type { GroupOwnerReads, GroupUnitRow, GroupUnitState } from '../../src/projection/groups/units.ts';

/*
 * Catalog and the seller's group unit rows as the group runner sees them, for tests that build and catch up a
 * Category unit over a Core store: the in-memory one in unit tests, PostgreSQL Core in integration tests.
 */

export const categoryIdOf = (index: number) => `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const edgesAt = '2026-12-17T10:00:00.000000Z';

export interface OwnerCategory {
  readonly label: string;
  readonly labelRevision: number;
}

/** Catalog as the runner reads it: public Categories by id, and the change answers the test scripts in order. */
export const catalogOf = (inventory: Map<string, OwnerCategory>, answers: unknown[]) => {
  const reads: string[] = [];
  const rowsOf = (ids: readonly string[]) =>
    ids.flatMap((categoryId) => {
      const category = inventory.get(categoryId);
      return category === undefined ? [] : [{ categoryId, ...category }];
    });
  const owners: GroupOwnerReads = {
    categoryChanges: (afterEpoch, _edgesAfter, limit) =>
      Effect.suspend(() => {
        reads.push(`changes:${afterEpoch}:${String(limit)}`);
        return Schema.decodeUnknownEffect(PublicCategoryChangesRowSchema)(answers.shift()).pipe(Effect.orDie);
      }),
    categoryDocuments: (_locale, page, limit) =>
      Effect.sync(() => {
        reads.push(Option.isSome(page.ids) ? `keyed:${String(page.ids.value.length)}` : `page:${String(limit)}`);
        if (Option.isSome(page.ids)) {
          return rowsOf(page.ids.value);
        }
        const after = Option.getOrElse(page.after, () => '');
        return rowsOf(
          [...inventory.keys()]
            .toSorted()
            .filter((key) => key > after)
            .slice(0, limit),
        );
      }),
    contentChanges: () => Effect.die('No Content read is expected'),
    contentDocuments: () => Effect.die('No Content read is expected'),
  };
  return { owners, reads };
};

export const changesAnswer = (fields: Partial<typeof PublicCategoryChangesRowSchema.Encoded> = {}) => ({
  categoryIds: [],
  edgesAt,
  incarnation: '60000000-0000-4000-8000-000000000001',
  more: false,
  nextEdge: null,
  restart: false,
  sourceEpoch: '7',
  watermark: '0',
  ...fields,
});

/** The seller's unit rows as the runner routines keep them, and every write in order. */
export const sellerOf = (initial: GroupUnitRow) => {
  let row = initial;
  const writes: string[] = [];
  const state: GroupUnitState = {
    attachUnits: () =>
      Effect.sync(() => {
        writes.push('attach');
        return [];
      }),
    readUnits: () => Effect.sync(() => [row]),
    rebuildUnits: () =>
      Effect.sync(() => {
        writes.push('rebuild-all');
        row = { ...row, build: Option.some({}) };
        return [row.unitId];
      }),
    recordBuild: (_unitId, build) =>
      Effect.sync(() => {
        writes.push(Option.isSome(build) && build.value.begun !== undefined ? 'checkpoint' : 'rebuild');
        row = { ...row, build };
      }),
    recordCatchUp: (_unitId, coverage, skipped) =>
      Effect.sync(() => {
        writes.push(`catch-up:${coverage.coveredPosition}`);
        row = {
          ...row,
          coreActiveRevision: Option.some(coverage.coreActiveRevision),
          coreInvalidationRevision: Option.some(coverage.coreInvalidationRevision),
          coveredAtMs: Option.some(String(coverage.coveredAtMs)),
          coveredPosition: Option.some(coverage.coveredPosition),
          nextEdgeMs: coverage.nextEdgeMs.pipe(Option.map(String)),
          skippedCount: row.skippedCount + skipped,
        };
      }),
    requestUnit: () => Effect.succeed(false),
    retireUnits: () =>
      Effect.sync(() => {
        writes.push('retire');
        return [];
      }),
    serveUnit: (_unitId, coverage, incarnation, skipped) =>
      Effect.sync(() => {
        writes.push(`serve:${coverage.coveredPosition}`);
        row = {
          ...row,
          build: Option.none(),
          coreActiveRevision: Option.some(coverage.coreActiveRevision),
          coreInvalidationRevision: Option.some(coverage.coreInvalidationRevision),
          coveredAtMs: Option.some(String(coverage.coveredAtMs)),
          coveredPosition: Option.some(coverage.coveredPosition),
          incarnation,
          nextEdgeMs: coverage.nextEdgeMs.pipe(Option.map(String)),
          skippedCount: skipped,
          state: 'SERVING',
        };
      }),
  };
  return { current: () => row, state, writes };
};

export const inventoryOf = (count: number) =>
  new Map(
    Array.from({ length: count }, (_, index) => [
      categoryIdOf(index + 1),
      { label: `Kategorie ${String(index + 1)}`, labelRevision: 1 },
    ]),
  );
