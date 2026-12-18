import { NodeChildProcessSpawner, NodeServices } from '@effect/platform-node';
import { DateTime, Effect, Exit, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { sql } from 'drizzle-orm';
import { AccessFieldGroupSchema } from '../../src/authorization/access-declaration.ts';
import type { AccessFieldGroup } from '../../src/authorization/access-declaration.ts';
import { makeReleasedSearchPaths } from '../../src/access/enforcement/released-search-paths.ts';
import type { ReleasedSearchUnit } from '../../src/access/enforcement/released-search-paths.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { accessCatalogEntries, accessCatalogSnapshots } from '../../src/db/schema.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../src/testing/isolated-native-database.ts';

/*
 * One staff discovery decides the released field gates of its whole page in ONE read of the release
 * history (`ReleasedSearchPathsService.gatesOf`) instead of two statements per unit (#1599). The
 * decision must not move: every unit's answer has to be what `governed` and `otherReadGates` answer
 * for it alone, from the same rows. This suite seeds a small release history that exercises the
 * lineage walk backwards, a sibling read of the same resource, and a publication that stored a group
 * without its paths, and compares the batched answers with the per-unit ones.
 *
 * PostgreSQL-backed: CI is its first run (the sharded `packages/core-runtime` integration jobs).
 */

const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
);

const release = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`;
const OLDER = release('1');
/** The newest interpreted release: it renames the list read and still gates the name beside it. */
const NEWEST = release('2');
/** The newest release of all, and it stored one group without its paths. */
const LEGACY = release('3');

const ORDER_READ = 'orders.core.order.search';
const ORDER_SEARCH_V2 = 'orders.core.order.search-v2';
const ORDER_DETAIL = 'orders.core.order.detail';
const ORDER_LEGACY = 'orders.core.order.legacy';
const ORDER_NAME_GROUP = 'orders.core.order.search.name';
const ORDER_DETAIL_NAME_GROUP = 'orders.core.order.detail.name';
const ORDER_LEGACY_GROUP = 'orders.core.order.legacy.name';

/** The deployed field groups of the order units, as the code declares them. */
const DECLARED: readonly AccessFieldGroup[] = [
  Schema.decodeSync(AccessFieldGroupSchema)({
    fieldClass: 'personal',
    fields: ['name', 'buyerName'],
    key: ORDER_NAME_GROUP,
    kind: 'field_read',
    modes: ['run'],
    placement: { group: 'orders', level: 'basic' },
    risk: 'sensitive',
    selectors: [],
  }),
];

/** One stored release entry: the capability key and the JSON the writer stored for it. */
interface StoredEntry {
  readonly json: string;
  readonly key: string;
}

/** One release entry as a release carries it; a group may be stored without its paths. */
const stored = (
  key: string,
  entryJson: {
    readonly fields?: readonly string[];
    readonly kind: 'field_read' | 'read';
    readonly lineage?: { readonly renamedFrom?: readonly string[] };
    readonly parentKey?: string;
    readonly searchAliasesRecorded?: boolean;
  },
): StoredEntry => ({
  json: JSON.stringify({
    ...entryJson,
    key,
    modes: ['run'],
    placement: { group: 'orders', level: 'basic' },
    risk: 'sensitive',
  }),
  key,
});

const RELEASES: readonly (readonly [string, Date, readonly StoredEntry[]])[] = [
  [
    OLDER,
    DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
    [
      stored(ORDER_READ, { kind: 'read' }),
      stored(ORDER_NAME_GROUP, { fields: ['name'], kind: 'field_read', parentKey: ORDER_READ }),
      stored(ORDER_DETAIL, { kind: 'read' }),
      stored(ORDER_DETAIL_NAME_GROUP, { fields: ['name'], kind: 'field_read', parentKey: ORDER_DETAIL }),
    ],
  ],
  [
    NEWEST,
    DateTime.toDateUtc(DateTime.makeUnsafe('2026-02-01T00:00:00.000Z')),
    [
      // The list read moved to a new key and the release records the name it had.
      stored(ORDER_SEARCH_V2, { kind: 'read', lineage: { renamedFrom: [ORDER_READ] } }),
      stored(ORDER_NAME_GROUP, {
        fields: ['name', 'buyerName'],
        kind: 'field_read',
        lineage: { renamedFrom: [ORDER_READ] },
        parentKey: ORDER_READ,
        searchAliasesRecorded: true,
      }),
      stored(ORDER_DETAIL, { kind: 'read' }),
      stored(ORDER_DETAIL_NAME_GROUP, {
        fields: ['name'],
        kind: 'field_read',
        parentKey: ORDER_DETAIL,
        searchAliasesRecorded: true,
      }),
    ],
  ],
  [
    LEGACY,
    DateTime.toDateUtc(DateTime.makeUnsafe('2026-03-01T00:00:00.000Z')),
    [
      stored(ORDER_LEGACY, { kind: 'read' }),
      // A publication that stored a field group without its paths: its own unit cannot be interpreted.
      stored(ORDER_LEGACY_GROUP, { kind: 'field_read', parentKey: ORDER_LEGACY }),
    ],
  ],
];

const UNITS: readonly ReleasedSearchUnit[] = [
  { groups: DECLARED, unit: { moduleId: 'orders.core', parentKey: ORDER_READ, resourceType: 'orders.core.order' } },
  {
    groups: DECLARED,
    unit: { moduleId: 'orders.core', parentKey: ORDER_SEARCH_V2, resourceType: 'orders.core.order' },
  },
  // The sibling read of the same resource: its fields are other reads' gates for the units above.
  { groups: DECLARED, unit: { moduleId: 'orders.core', parentKey: ORDER_DETAIL, resourceType: 'orders.core.order' } },
  // No publication ever named this parent, so the declaration alone decides.
  {
    groups: DECLARED,
    unit: { moduleId: 'orders.core', parentKey: 'orders.core.order.unpublished', resourceType: 'orders.core.order' },
  },
];

const LEGACY_UNIT: ReleasedSearchUnit = {
  groups: DECLARED,
  unit: { moduleId: 'orders.core', parentKey: ORDER_LEGACY, resourceType: 'orders.core.order' },
};

/** The suite's own database, migrated and seeded with the release history above. */
const seam = Effect.gen(function* releasedSearchSeam() {
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'performance-1599-released-search-gates',
  });
  yield* isolated.migrateCoreSchema();
  const { executor: admin } = yield* makeCoreDatabase(isolated.connections.admin, DATABASE_POOLS.operator);
  const { executor: runtime } = yield* makeCoreDatabase(isolated.connections.runtime, DATABASE_POOLS.ownerRequest);
  const digests = ['a', 'b', 'c'] as const;
  for (const [index, [catalogSnapshotId, publishedAt]] of RELEASES.entries()) {
    const hex = digests[index] ?? 'd';
    yield* admin.insert(accessCatalogSnapshots).values({ catalogSnapshotId, digest: hex.repeat(64), publishedAt });
  }
  for (const [catalogSnapshotId, , entries] of RELEASES) {
    yield* admin.execute(
      sql`insert into ${accessCatalogEntries} (catalog_snapshot_id, capability_key, entry_json) values ${sql.join(
        entries.map(({ json, key }) => sql`(${catalogSnapshotId}::uuid, ${key}, ${json}::jsonb)`),
        sql`, `,
      )}`,
      'objects',
    );
  }
  return makeReleasedSearchPaths({ executor: runtime });
});

it.layer(nativeServices, { excludeTestServices: true })(
  'one read of the release history decides the gates of the whole page',
  (suite) => {
    suite.effect(
      'every unit of a page gets the answer its own governed and other-read reads give for it alone',
      () =>
        Effect.gen(function* sameGatesAsPerUnitReads() {
          const releases = yield* seam;
          const page = yield* releases.gatesOf(UNITS);
          expect(page).toHaveLength(UNITS.length);
          for (const [index, { groups, unit }] of UNITS.entries()) {
            const answer = page[index];
            const governed = yield* Effect.exit(releases.governed(unit.parentKey, groups));
            if (Exit.isFailure(governed)) {
              // Only a publication whose paths cannot be read may refuse, and it refuses its own unit alone.
              expect(answer).toEqual({ kind: 'unknown' });
              continue;
            }
            expect(answer).toEqual({
              gates: governed.value,
              kind: 'gates',
              otherReads: yield* releases.otherReadGates(unit),
            });
            // The same unit alone in a page answers the same, so the tagging never crosses units.
            expect(yield* releases.gatesOf([{ groups, unit }])).toEqual([answer]);
          }
          expect(yield* releases.gatesOf([])).toEqual([]);
          return yield* Effect.void;
        }),
      { timeout: 120_000 },
    );

    suite.effect(
      'an uninterpretable publication withholds its own unit, an unpublished parent keeps the declaration',
      () =>
        Effect.gen(function* unknownUnitAlone() {
          const releases = yield* seam;
          const [legacy, unpublished] = yield* releases.gatesOf([
            LEGACY_UNIT,
            {
              groups: DECLARED,
              unit: {
                moduleId: 'orders.core',
                parentKey: 'orders.core.order.unpublished',
                resourceType: 'orders.core.order',
              },
            },
          ]);
          expect(legacy).toEqual({ kind: 'unknown' });
          expect(yield* Effect.flip(releases.governed(ORDER_LEGACY, DECLARED))).toMatchObject({
            unknownFieldMapping: true,
          });
          // Before the first publication named this parent, no path was ever protected: the deploy decides.
          expect(unpublished?.kind).toBe('gates');
          if (unpublished?.kind !== 'gates') {
            return yield* Effect.void;
          }
          expect(unpublished.gates).toEqual(DECLARED);
          expect(unpublished.otherReads.everyField).toBe(false);
          return yield* Effect.void;
        }),
      { timeout: 120_000 },
    );
  },
);
