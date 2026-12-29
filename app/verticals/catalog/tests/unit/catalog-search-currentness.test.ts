import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import {
  CatalogSearchBasisSchema,
  CatalogSearchCurrentnessResponseSchema,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import {
  CatalogSearchBasisUnavailable,
  captureCatalogSearchReadInstant,
  readCatalogSearchBasis,
  readCatalogSearchCurrentness,
} from '../../src/persistence/catalog-search-currentness.ts';
import { CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION } from '../../src/persistence/discovery-fence-sql.ts';

const tenantId = 'a1111111-1111-4111-8111-111111111111';
const foreignTenantId = 'b1111111-1111-4111-8111-111111111111';
const incarnation = 'c1111111-1111-4111-8111-111111111111';
const otherIncarnation = 'd1111111-1111-4111-8111-111111111111';
const boundary = '2027-01-01T00:00:00.123456Z';
const laterBoundary = '2027-01-01T00:00:00.123457Z';
const role = 'ontos_runtime';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:catalog-search-currentness-test:run:1',
    authMethod: 'system',
    principalId: 'e1111111-1111-4111-8111-111111111111',
    tenantId,
  }),
  correlationId: 'catalog-search-currentness-test',
};
const basis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation,
  inventoryEpoch: '7',
  locale: 'cs',
  nextBoundary: boundary,
  schemaVersion: '1',
  sourceEpoch: '41',
  tenantId,
});
const { nextBoundary: _boundary, ...unboundedBasis } = basis;

interface OwnerRow {
  readonly incarnation: string;
  readonly inventoryEpoch: string;
  readonly nextBoundary: string | null;
  readonly sourceEpoch: string;
}
const ownerRow = { incarnation, inventoryEpoch: '7', nextBoundary: boundary, sourceEpoch: '41' } as const;

interface Statement {
  readonly params: readonly unknown[];
}
interface Script {
  readonly fail?: boolean;
  readonly instant?: string;
  readonly owner?: readonly OwnerRow[];
}

const scopedRows = (sql: string) => {
  if (sql.includes("set_config('ontos.tenant_id'")) {
    return [{ legal_entity_id: '', role, tenant_id: tenantId }];
  }
  return sql.includes('current_user') ? [{ role }] : [];
};
const positional = (values: readonly unknown[]) => Object.fromEntries(values.map((value, index) => [index, value]));
const ownerRows = (rows: readonly OwnerRow[]) =>
  rows.map((row) => positional([row.incarnation, row.inventoryEpoch, row.nextBoundary, row.sourceEpoch]));

const fixture = (script: Script = {}) => {
  const measured: Statement[] = [];
  let measuring = false;
  const execute = (sql: string, params: readonly unknown[]) => {
    if (measuring) {
      measured.push({ params });
    }
    if (!sql.includes('"catalog"') && !sql.includes('clock_timestamp')) {
      return Effect.succeed(scopedRows(sql));
    }
    if (script.fail === true) {
      return Effect.fail(new SqlError({ reason: new UnknownError({ cause: 'Injected persistence fault' }) }));
    }
    return Effect.succeed(
      sql.includes('search_source_basis')
        ? ownerRows(script.owner ?? [ownerRow])
        : [positional([script.instant ?? '2026-12-04T10:11:12.345Z'])],
    );
  };
  return {
    layer: scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(Layer.provideMerge(Reactivity.layer)),
    measured,
    start: Effect.sync(() => {
      measuring = true;
    }),
    stop: Effect.sync(() => {
      measuring = false;
    }),
  };
};

const scoped = <A, E>(
  script: ReturnType<typeof fixture>,
  run: (executor: ScopedTransactionExecutor) => Effect.Effect<A, E>,
) => {
  const measure = (executor: ScopedTransactionExecutor) =>
    Effect.acquireUseRelease(
      script.start,
      () => run(executor),
      () => script.stop,
    );
  return Effect.gen(function* transact() {
    const databaseContext = yield* Layer.build(script.layer);
    const db = yield* makeWithDefaults().pipe(Effect.provideContext(databaseContext));
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(Effect.flatMap(measure)),
    );
  }).pipe(Effect.scoped);
};

const verify = (expectedBasis: CatalogSearchBasis, script: ReturnType<typeof fixture>) =>
  scoped(script, (executor) => readCatalogSearchCurrentness(executor, { expectedBasis, tenantId }));

const [currentAnswer, staleAnswer, unavailableAnswer] = CatalogSearchCurrentnessResponseSchema.members;
const current = currentAnswer.make({});
const stale = staleAnswer.make({});
const unavailable = unavailableAnswer.make({});

describe('catalog search currentness', () => {
  it.effect('checks currentness for the requested tenant', () =>
    Effect.gen(function* oneStatement() {
      const script = fixture();
      expect(yield* verify(basis, script)).toEqual(current);
      expect(script.measured.flatMap(({ params }) => params)).toContain(tenantId);
    }),
  );

  it.effect('is CURRENT on equal owner stamps, with and without a boundary, and the answer has no field', () =>
    Effect.gen(function* equalStamps() {
      const bounded = yield* verify(basis, fixture());
      const unbounded = yield* verify(unboundedBasis, fixture({ owner: [{ ...ownerRow, nextBoundary: null }] }));
      expect(bounded).toEqual(current);
      expect(unbounded).toEqual(current);
    }),
  );

  const changes: readonly (readonly [string, CatalogSearchBasis, OwnerRow])[] = [
    ['incarnation', basis, { ...ownerRow, incarnation: otherIncarnation }],
    ['source epoch', basis, { ...ownerRow, sourceEpoch: '42' }],
    ['inventory epoch', basis, { ...ownerRow, inventoryEpoch: '8' }],
    ['boundary present to absent', basis, { ...ownerRow, nextBoundary: null }],
    ['boundary absent to present', unboundedBasis, ownerRow],
    ['boundary changed', basis, { ...ownerRow, nextBoundary: laterBoundary }],
  ];
  for (const [name, expected, owner] of changes) {
    it.effect(`is STALE when only the ${name} differs`, () =>
      Effect.gen(function* changed() {
        const answer = yield* verify(expected, fixture({ owner: [owner] }));
        expect(answer).toEqual(stale);
      }),
    );
  }

  it.effect('answers a foreign-tenant basis STALE without any measured statement', () =>
    Effect.gen(function* foreign() {
      const script = fixture();
      expect(yield* verify({ ...basis, tenantId: foreignTenantId }, script)).toEqual(stale);
      expect(script.measured).toEqual([]);
    }),
  );

  it.effect('answers a failing or empty owner read UNAVAILABLE', () =>
    Effect.gen(function* failing() {
      expect(yield* verify(basis, fixture({ fail: true }))).toEqual(unavailable);
      expect(yield* verify(basis, fixture({ owner: [] }))).toEqual(unavailable);
      expect(yield* verify(basis, fixture({ owner: [ownerRow, ownerRow] }))).toEqual(unavailable);
      expect(
        yield* verify(basis, fixture({ owner: [{ ...ownerRow, nextBoundary: '2027-01-01T00:00:00.123Z' }] })),
      ).toEqual(unavailable);
    }),
  );

  it.effect('reads a tenant without rows at epoch zero on the constant incarnation', () =>
    Effect.gen(function* empty() {
      const epochZeroRow = {
        incarnation: CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION,
        inventoryEpoch: '0',
        nextBoundary: null,
        sourceEpoch: '0',
      } as const;
      const owner = yield* scoped(fixture({ owner: [epochZeroRow] }), (executor) =>
        readCatalogSearchBasis(executor, { at: 'CLOCK', locale: 'cs', tenantId }),
      );
      const epochZeroBasis = {
        ...unboundedBasis,
        incarnation: CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION,
        inventoryEpoch: '0',
        sourceEpoch: '0',
      };
      expect(owner).toEqual(epochZeroBasis);
      expect(yield* verify(epochZeroBasis, fixture({ owner: [epochZeroRow] }))).toEqual(current);
      expect(
        yield* verify(
          epochZeroBasis,
          fixture({
            owner: [{ incarnation: otherIncarnation, inventoryEpoch: '0', nextBoundary: null, sourceEpoch: '1' }],
          }),
        ),
      ).toEqual(stale);
    }),
  );

  it.effect('uses the captured millisecond instant for the tenant boundary', () =>
    Effect.gen(function* captured() {
      const instant = '2026-12-04T10:11:12.345Z';
      const script = fixture({ instant });
      const owner = yield* scoped(script, (executor) =>
        captureCatalogSearchReadInstant(executor).pipe(
          Effect.tap((at) => Effect.sync(() => expect(DateTime.formatIso(at)).toBe(instant))),
          Effect.flatMap((at) => readCatalogSearchBasis(executor, { at, locale: 'cs', tenantId })),
        ),
      );
      expect(owner).toEqual(basis);
      expect(script.measured.some(({ params }) => params.includes(tenantId) && params.includes(instant))).toBe(true);
    }),
  );

  it.effect('rejects an instant spelling that is not the exact millisecond UTC form', () =>
    Effect.gen(function* lossy() {
      const failure = yield* Effect.flip(
        scoped(fixture({ instant: '2026-12-04T10:11:12.3456Z' }), captureCatalogSearchReadInstant),
      );
      expect(failure).toBeInstanceOf(CatalogSearchBasisUnavailable);
    }),
  );
});
