import { NodeChildProcessSpawner, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Cause, DateTime, Effect, Exit, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { AccessFieldGroupSchema } from '../../src/authorization/access-declaration.ts';
import type { AccessFieldGroup } from '../../src/authorization/access-declaration.ts';
import type { AccessDecisionUnavailable } from '../../src/access/decision/errors.ts';
import {
  hasUnrecordedSearchAliases,
  isPendingFieldGroup,
} from '../../src/access/enforcement/released-field-group-paths.ts';
import { makeReleasedSearchPaths } from '../../src/access/enforcement/released-search-paths.ts';
import type {
  ReleasedSearchPathsService,
  ReleasedSearchUnit,
  ReleasedSearchUnitGates,
} from '../../src/access/enforcement/released-search-paths.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { accessCatalogEntries, accessCatalogFieldPaths, accessCatalogSnapshots } from '../../src/db/schema.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../src/testing/isolated-native-database.ts';

/*
 * A staff discovery reads the release gates of its whole page in ONE read of the release history
 * (`ReleasedSearchPathsService.gatesOf`) instead of `governed` and `otherReadGates` once per unit (#1599).
 * This is access control: every unit must get exactly what its own two per-unit reads give it, refusals
 * included, whatever the order the page asks its units in. The suite seeds one history and compares the
 * two, unit by unit, with every marker of a group made explicit. The three release tables are global (no
 * tenant column and no row-level security), so one history serves every tenant and there is no tenant
 * scope to cross.
 *
 * PostgreSQL-backed: CI is its first run (the sharded `packages/core-runtime` integration jobs).
 */

const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
);

const MODULE = 'orders.core';
const RESOURCE = 'orders.core.order';
/** The list read today; R2 renamed it from BROWSE, and R3 published it again without the lineage. */
const LIST = 'orders.core.order.list';
const BROWSE = 'orders.core.order.browse';
/** Same module, and LIST's key is a prefix of its key: no walk of one may reach the other's groups. */
const ARCHIVED = 'orders.core.order.list-archived';
/** The sibling read of the same resource. */
const DETAIL = 'orders.core.order.detail';
/** No release ever named this read or its groups. */
const NEVER = 'orders.core.order.never';
/** Its R2 publication stored its group without paths and no operator recorded them: uninterpretable. */
const LEGACY = 'billing.core.invoice.list';

const LIST_NAME = `${LIST}.name`;
const BROWSE_NAME = `${BROWSE}.name`;
const ARCHIVED_TOTAL = `${ARCHIVED}.total`;
const ARCHIVED_STATUS = `${ARCHIVED}.status`;
const DETAIL_SECRET = `${DETAIL}.secret`;
const NEVER_NAME = `${NEVER}.name`;
const LEGACY_AMOUNT = `${LEGACY}.amount`;

// Release ids sort against publication order, so an order by id alone would read the wrong release first.
const R1 = '00000000-0000-4000-8000-000000000003';
const R2 = '00000000-0000-4000-8000-000000000001';
const R3 = '00000000-0000-4000-8000-000000000002';

/** One entry as a release stores it. */
interface StoredEntry {
  readonly fields?: readonly string[];
  readonly key: string;
  readonly kind: 'field_read' | 'read';
  readonly lineage?: { readonly renamedFrom?: readonly string[] };
  readonly parentKey?: string;
  readonly searchAliasesRecorded?: true;
}

const read = (key: string): StoredEntry => ({ key, kind: 'read' });

const renamedRead = (key: string, renamedFrom: readonly string[]): StoredEntry => ({
  ...read(key),
  lineage: { renamedFrom },
});

/** A field group stored without its paths and without the alias record, as a legacy publication stored it. */
const pathlessGroup = (parentKey: string, key: string): StoredEntry => ({ key, kind: 'field_read', parentKey });

/** A field group published before releases recorded aliases. */
const unrecordedGroup = (parentKey: string, key: string, fields: readonly string[]): StoredEntry => ({
  ...pathlessGroup(parentKey, key),
  fields,
});

const group = (parentKey: string, key: string, fields: readonly string[]): StoredEntry => ({
  ...unrecordedGroup(parentKey, key, fields),
  searchAliasesRecorded: true,
});

/** Three releases, oldest first, with what each retired. */
const RELEASES: readonly {
  readonly entries: readonly StoredEntry[];
  readonly id: string;
  readonly publishedAt: DateTime.Utc;
  readonly retired: readonly string[];
}[] = [
  {
    entries: [
      read(BROWSE),
      // Published before releases recorded aliases: its keys' aliases stay unknown.
      unrecordedGroup(BROWSE, BROWSE_NAME, ['name', 'buyerName', 'note']),
      read(DETAIL),
      // A legacy publication whose paths an operator recorded beside it afterwards.
      pathlessGroup(DETAIL, DETAIL_SECRET),
      read(ARCHIVED),
      group(ARCHIVED, ARCHIVED_TOTAL, ['total', 'margin']),
      read(LEGACY),
      group(LEGACY, LEGACY_AMOUNT, ['amount']),
    ],
    id: R1,
    publishedAt: DateTime.makeUnsafe('2026-01-01T00:00:00.000Z'),
    retired: [],
  },
  {
    // Supersedes R1: the list read is renamed, and every group changes its paths.
    entries: [
      renamedRead(LIST, [BROWSE]),
      group(LIST, LIST_NAME, ['name']),
      read(DETAIL),
      group(DETAIL, DETAIL_SECRET, ['secret', 'cost']),
      read(ARCHIVED),
      group(ARCHIVED, ARCHIVED_TOTAL, ['total']),
      read(LEGACY),
      pathlessGroup(LEGACY, LEGACY_AMOUNT),
    ],
    id: R2,
    publishedAt: DateTime.makeUnsafe('2026-02-01T00:00:00.000Z'),
    retired: [],
  },
  {
    // The newest release retires the archived total group, and drops the list read's lineage.
    entries: [
      read(LIST),
      group(LIST, LIST_NAME, ['name', 'buyerName']),
      read(DETAIL),
      group(DETAIL, DETAIL_SECRET, ['secret', 'cost']),
      read(ARCHIVED),
      read(LEGACY),
      group(LEGACY, LEGACY_AMOUNT, ['amount']),
    ],
    id: R3,
    publishedAt: DateTime.makeUnsafe('2026-03-01T00:00:00.000Z'),
    retired: [ARCHIVED_TOTAL],
  },
];

const declared = (key: string, fields: readonly string[]): AccessFieldGroup =>
  Schema.decodeSync(AccessFieldGroupSchema)({
    fieldClass: 'personal',
    fields: [...fields],
    key,
    kind: 'field_read',
    modes: ['run'],
    placement: { group: 'orders', level: 'basic' },
    risk: 'sensitive',
    selectors: [],
  });

const unitOf = (
  parentKey: string,
  groups: readonly AccessFieldGroup[],
  moduleId = MODULE,
  resourceType = RESOURCE,
): ReleasedSearchUnit => ({ groups, unit: { moduleId, parentKey, resourceType } });

/** The units in the order their reads were created; the running list read declares its former name. */
const LISTED = unitOf(LIST, [declared(LIST_NAME, ['name', 'buyerName', 'phone'])]);
const LIST_UNIT: ReleasedSearchUnit = { ...LISTED, unit: { ...LISTED.unit, lineage: { renamedFrom: [BROWSE] } } };
const ARCHIVED_UNIT = unitOf(ARCHIVED, [declared(ARCHIVED_STATUS, ['status'])]);
const DETAIL_UNIT = unitOf(DETAIL, [declared(DETAIL_SECRET, ['secret', 'cost'])]);
const NEVER_UNIT = unitOf(NEVER, [declared(NEVER_NAME, ['name'])]);
const LEGACY_UNIT = unitOf(LEGACY, [declared(LEGACY_AMOUNT, ['amount'])], 'billing.core', 'billing.core.invoice');
const CREATED = [LIST_UNIT, ARCHIVED_UNIT, DETAIL_UNIT, NEVER_UNIT, LEGACY_UNIT] as const;

/** Pages asked in orders other than the creation order, a unit asked twice included. */
const PAGES: readonly (readonly ReleasedSearchUnit[])[] = [
  [NEVER_UNIT, DETAIL_UNIT, LEGACY_UNIT, ARCHIVED_UNIT, LIST_UNIT],
  [ARCHIVED_UNIT, LIST_UNIT, NEVER_UNIT, DETAIL_UNIT, LEGACY_UNIT, ARCHIVED_UNIT],
  [DETAIL_UNIT, LIST_UNIT],
];

/** A group's own keys with its markers made explicit as booleans, so equality compares them. */
const visible = (groups: readonly AccessFieldGroup[]) =>
  groups.map((governed) => ({
    ...Object.fromEntries(Object.entries(governed)),
    fields: governed.fields,
    key: governed.key,
    pending: isPendingFieldGroup(governed),
    unrecorded: hasUnrecordedSearchAliases(governed),
  }));

/** An answer as it decides: the visible gates, or the refusal and whether it is the unknown-paths one. */
const decided = (exit: Exit.Exit<ReleasedSearchUnitGates, AccessDecisionUnavailable>) =>
  Exit.isSuccess(exit)
    ? { governed: visible(exit.value.governed), otherReads: exit.value.otherReads }
    : {
        refused: exit.cause.pipe(
          Cause.findErrorOption,
          Option.match({
            onNone: () => 'defect',
            onSome: (error) => (error.unknownFieldMapping === true ? 'unknown-field-mapping' : 'unavailable'),
          }),
        ),
      };

/** What the two per-unit reads give one unit: `otherReadGates` is never read after `governed` refuses. */
const perUnit = (releases: ReleasedSearchPathsService, { groups, unit }: ReleasedSearchUnit) =>
  Effect.gen(function* perUnitReads() {
    const governed = yield* releases.governed(unit.parentKey, groups);
    const otherReads = yield* releases.otherReadGates(unit);
    return { governed, otherReads };
  }).pipe(Effect.exit, Effect.map(decided));

/** What one page read gives each of its units, in the page's order. */
const batched = (releases: ReleasedSearchPathsService, page: readonly ReleasedSearchUnit[]) =>
  Effect.gen(function* batchedRead() {
    const gatesOf = yield* releases.gatesOf(page);
    return yield* Effect.forEach(page, (unit) => gatesOf(unit).pipe(Effect.exit, Effect.map(decided)), {
      concurrency: 1,
    });
  });

/** The rows a release history is stored as: each release, its retirements and its entries as JSON. */
const storedRows = (releases: typeof RELEASES) =>
  releases.map(({ entries, id, publishedAt, retired }) => ({
    entries: entries.map((entry) => ({
      json: JSON.stringify({
        ...entry,
        modes: ['run'],
        placement: { group: 'orders', level: 'basic' },
        risk: 'sensitive',
      }),
      key: entry.key,
    })),
    id,
    publishedAt: DateTime.formatIso(publishedAt),
    retiredJson: JSON.stringify(
      retired.map((key) => ({ key, moduleKey: MODULE, reason: 'Retired by the test release', retiredIn: 'r3' })),
    ),
  }));

/** The suite's own database, migrated, with the given release history. */
const seam = (releases: typeof RELEASES) =>
  Effect.gen(function* releasedSearchSeam() {
    const isolated = yield* makeIsolatedNativeDatabaseFixture({
      mode: 'empty',
      purpose: 'performance-1599-released-search-gates',
    });
    yield* isolated.migrateCoreSchema();
    const { executor: admin } = yield* makeCoreDatabase(isolated.connections.admin, DATABASE_POOLS.operator);
    const { executor: runtime } = yield* makeCoreDatabase(isolated.connections.runtime, DATABASE_POOLS.ownerRequest);
    for (const [index, { entries, id, publishedAt, retiredJson }] of storedRows(releases).entries()) {
      yield* admin.execute(
        sql`insert into ${accessCatalogSnapshots} (catalog_snapshot_id, digest, published_at, retired_json)
          values (${id}::uuid, ${String(index + 1).repeat(64)}, ${publishedAt}::timestamptz, ${retiredJson}::jsonb)`,
        'objects',
      );
      yield* admin.execute(
        sql`insert into ${accessCatalogEntries} (catalog_snapshot_id, capability_key, entry_json) values ${sql.join(
          entries.map(({ json, key }) => sql`(${id}::uuid, ${key}, ${json}::jsonb)`),
          sql`, `,
        )}`,
        'objects',
      );
    }
    if (releases.some(({ id }) => id === R1)) {
      yield* admin.execute(
        sql`insert into ${accessCatalogFieldPaths} (catalog_snapshot_id, capability_key, field_path)
          values (${R1}::uuid, ${DETAIL_SECRET}, 'secret')`,
        'objects',
      );
    }
    return { admin, releases: makeReleasedSearchPaths({ executor: runtime }), runtime };
  });

it.layer(nativeServices, { excludeTestServices: true })(
  'one read of the release history gives every unit exactly what its own reads give it',
  (suite) => {
    suite.effect(
      'every unit of every page, in any order, equals its own governed and other-read reads',
      () =>
        Effect.gen(function* sameAsPerUnitReads() {
          const { releases } = yield* seam(RELEASES);
          const reference = new Map<ReleasedSearchUnit, ReturnType<typeof decided>>();
          for (const unit of CREATED) {
            reference.set(unit, yield* perUnit(releases, unit));
          }
          for (const page of PAGES) {
            const answers = yield* batched(releases, page);
            expect(answers).toEqual(page.map((unit) => reference.get(unit)));
          }
          for (const unit of CREATED) {
            // Alone in a page, a unit answers the same: no other unit's question reaches its answer.
            expect(yield* batched(releases, [unit])).toEqual([reference.get(unit)]);
          }
          // A unit the read was not asked about is refused, never answered open.
          const gatesOf = yield* releases.gatesOf([LIST_UNIT]);
          expect(decided(yield* Effect.exit(gatesOf(NEVER_UNIT)))).toEqual({ refused: 'unavailable' });

          // The decisions themselves, so a defect shared by both reads cannot pass as agreement.
          const [list, archived, detail, never, legacy] = yield* batched(releases, CREATED);
          expect(legacy).toEqual({ refused: 'unknown-field-mapping' });
          const governedPaths = (answer: ReturnType<typeof decided> | undefined) =>
            answer !== undefined && 'governed' in answer
              ? answer.governed.map(({ fields, key, pending, unrecorded }) => ({ fields, key, pending, unrecorded }))
              : answer;
          // R3 names name and buyerName; phone is the deploy's alone; note was retired after BROWSE's R1.
          expect(governedPaths(list)).toEqual([
            { fields: ['name', 'buyerName'], key: LIST_NAME, pending: false, unrecorded: false },
            { fields: ['phone'], key: LIST_NAME, pending: true, unrecorded: false },
            { fields: ['note'], key: BROWSE_NAME, pending: true, unrecorded: true },
          ]);
          // Not one group of LIST: ARCHIVED's key only starts with LIST's.
          expect(governedPaths(archived)).toEqual([
            { fields: ['status'], key: ARCHIVED_STATUS, pending: true, unrecorded: false },
            { fields: ['total'], key: ARCHIVED_TOTAL, pending: true, unrecorded: false },
            { fields: ['margin'], key: ARCHIVED_TOTAL, pending: true, unrecorded: false },
          ]);
          expect(governedPaths(detail)).toEqual([
            { fields: ['secret', 'cost'], key: DETAIL_SECRET, pending: false, unrecorded: true },
          ]);
          // Releases exist and none names it: every declared path waits for one, never open.
          expect(governedPaths(never)).toEqual([
            { fields: ['name'], key: NEVER_NAME, pending: true, unrecorded: false },
          ]);
          const otherReads = (answer: ReturnType<typeof decided> | undefined) =>
            answer !== undefined && 'otherReads' in answer
              ? { everyField: answer.otherReads.everyField, paths: answer.otherReads.paths.toSorted() }
              : undefined;
          expect(otherReads(list)).toEqual({ everyField: false, paths: ['cost', 'margin', 'secret', 'total'] });
          // NEVER's read was in no release, so DETAIL's unrecorded group may have gated any of its fields.
          expect(otherReads(never)?.everyField).toBe(true);
          return yield* Effect.void;
        }),
      { timeout: 120_000 },
    );

    suite.effect(
      'a governed read reads only its own groups of a release history that grew with every deployment',
      () =>
        Effect.gen(function* grownHistory() {
          const { admin, releases, runtime } = yield* seam(RELEASES);
          const before = visible(yield* releases.governed(LIST, LIST_UNIT.groups));
          yield* admin.execute(
            sql`insert into ${accessCatalogSnapshots} (catalog_snapshot_id, digest, published_at)
              select gen_random_uuid(), lpad(to_hex(release), 64, '0'), '2025-01-01'::timestamptz + release * interval '1 hour'
              from generate_series(1, 60) as release`,
            'objects',
          );
          yield* admin.execute(
            sql`insert into ${accessCatalogEntries} (catalog_snapshot_id, capability_key, entry_json)
              select older.catalog_snapshot_id, entry.key,
                jsonb_strip_nulls(jsonb_build_object('key', entry.key, 'kind', 'read', 'parentKey', entry.parent))
              from ${accessCatalogSnapshots} as older
              cross join (
                select 'filler.core.item' || number || '.read' as key,
                  case when number % 10 = 0 then 'filler.core.item' || number - 1 || '.read' end as parent
                from generate_series(1, 600) as number
              ) as entry
              where older.published_at < '2026-01-01'`,
            'objects',
          );
          yield* admin.execute(sql`analyze ${accessCatalogEntries}, ${accessCatalogSnapshots}`, 'objects');
          const grown = yield* runtime.transaction((transaction) =>
            Effect.gen(function* countedRead() {
              const governed = yield* releases.governed(LIST, LIST_UNIT.groups, transaction);
              const [scanned] = yield* transaction.execute<{ readonly entries: number }>(
                sql`select seq_tup_read::integer as entries from pg_stat_xact_user_tables
                  where schemaname = 'core' and relname = 'access_catalog_entries'`,
                'objects',
              );
              return { governed: visible(governed), scanned };
            }),
          );
          expect(grown.governed).toEqual(before);
          // 60 releases of 600 entries each were added: the read walks less than one of them, not the history.
          expect(grown.scanned?.entries).toBeLessThan(600);
          return yield* Effect.void;
        }),
      { timeout: 120_000 },
    );

    suite.effect(
      'before any release the declaration decides, for the page read as for the per-unit reads',
      () =>
        Effect.gen(function* noReleaseYet() {
          const { releases } = yield* seam([]);
          const page = [NEVER_UNIT, LIST_UNIT, LEGACY_UNIT];
          const reference: ReturnType<typeof decided>[] = [];
          for (const unit of page) {
            reference.push(yield* perUnit(releases, unit));
          }
          expect(yield* batched(releases, page)).toEqual(reference);
          expect(reference).toEqual(
            page.map(({ groups }) => ({ governed: visible(groups), otherReads: { everyField: false, paths: [] } })),
          );
          return yield* Effect.void;
        }),
      { timeout: 120_000 },
    );
  },
);
