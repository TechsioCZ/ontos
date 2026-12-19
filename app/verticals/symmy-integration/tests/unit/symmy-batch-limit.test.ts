import { fileURLToPath } from 'node:url';

import { NodeFileSystem } from '@effect/platform-node';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Array as EffectArray, Effect, FileSystem, Order, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { SymmyInternalExecutionPlanSchema, SymmyPinnedJobPlanSchema } from '../../shared/domain/symmy-job-execution.ts';

const migrationsDirectory = fileURLToPath(new URL('../../drizzle/', import.meta.url));

const uuid = (index: number) => `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

const internalItem = (index: number) => ({
  effects: [],
  itemKey: `item-${index}`,
  source: {
    entityKind: 'fixture',
    issuerId: 'internal',
    sourceNamespace: 'internal',
    sourceRecordId: `record-${index}`,
  },
  sourceOccurrenceId: `occurrence-${index}`,
  unsupportedBranches: [{ branchKey: 'price', kind: 'PriceHint' }],
});

const pinnedItem = (index: number) => ({
  effects: [],
  itemId: uuid(index),
  itemKey: `item-${index}`,
  unsupportedBranches: [{ branchId: uuid(index), branchKey: 'price', kind: 'PriceHint' }],
});

const items = <Item>(count: number, item: (index: number) => Item) =>
  Array.from({ length: count }, (_, index) => item(index));

it('accepts an operator plan of exactly the batch limit and refuses one item more', () => {
  const decode = Schema.decodeUnknownResult(SymmyInternalExecutionPlanSchema);
  expect(Result.isSuccess(decode({ items: items(SYMMY_BATCH_MAX_PLAN_ITEMS, internalItem) }))).toBe(true);
  expect(Result.isFailure(decode({ items: items(SYMMY_BATCH_MAX_PLAN_ITEMS + 1, internalItem) }))).toBe(true);
});

it('accepts a pinned plan of exactly the batch limit and refuses one item more', () => {
  const decode = Schema.decodeUnknownResult(SymmyPinnedJobPlanSchema);
  expect(Result.isSuccess(decode({ items: items(SYMMY_BATCH_MAX_PLAN_ITEMS, pinnedItem) }))).toBe(true);
  expect(Result.isFailure(decode({ items: items(SYMMY_BATCH_MAX_PLAN_ITEMS + 1, pinnedItem) }))).toBe(true);
});

it.layer(NodeFileSystem.layer)('Symmy database plan bound', (suite) => {
  suite.effect('matches the batch limit in the newest definition of the pinning routine', () =>
    Effect.gen(function* newestRoutine() {
      const fileSystem = yield* FileSystem.FileSystem;
      const folders = EffectArray.sort(yield* fileSystem.readDirectory(migrationsDirectory), Order.String);
      const migrations = yield* Effect.forEach(
        folders,
        (folder) => fileSystem.readFileString(`${migrationsDirectory}${folder}/migration.sql`),
        { concurrency: 8 },
      );
      const definitions = migrations
        .join('\n--> statement-breakpoint\n')
        .split('--> statement-breakpoint')
        .filter((statement) => /FUNCTION symmy_integration\.pin_symmy_fixture_plan\(\s*p_plan/u.test(statement))
        .filter((statement) => /CREATE (?:OR REPLACE )?FUNCTION/u.test(statement));
      const bound = /jsonb_array_length\(p_plan->'items'\) NOT BETWEEN 1 AND (?<maximum>\d+) /u.exec(
        definitions.at(-1) ?? '',
      );
      expect(Number(bound?.groups?.['maximum'])).toBe(SYMMY_BATCH_MAX_PLAN_ITEMS);
    }),
  );
});
