import { loadModule, parseSync } from 'libpg-query';
import type { Node } from 'libpg-query';
import { randomUUID } from 'node:crypto';
import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, Effect, Exit, Layer, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { MerchandiseCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import { MerchandiseNotFound } from '../../shared/errors/merchandise-not-found.ts';
import { MerchandiseRevisionConflict } from '../../shared/errors/merchandise-revision-conflict.ts';
import { PLAYGROUND_COMPANY, PLAYGROUND_TENANT } from '../../shared/domain/playground-catalog-bootstrap.ts';
import { merchandiseRelations } from '../../src/database/schema.ts';
import { assertMerchandiseSearchPublished } from '../../src/services/catalog-publication.ts';
import { storefrontProducts } from '../../src/services/merchandise-queries.ts';
import { EMPTY_CATALOG_HEAD, lockHeadForWrite } from '../../src/services/merchandise-store.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { TEST_FETCHED_TAX } from '../support/tax-fixtures.ts';

/*
 * A company whose catalog head row was never written. Real Drizzle SQL runs against a scripted connection holding
 * the company's head in memory, so each case shows exactly which head statements a read and a first write issue.
 */

const installsScope = (targets: readonly Node[]) =>
  targets.filter((target) => {
    const value = 'ResTarget' in target ? target.ResTarget.val : undefined;
    const name = value && 'FuncCall' in value ? value.FuncCall.funcname?.at(-1) : undefined;
    return name !== undefined && 'String' in name && name.String.sval === 'set_config';
  }).length === 2;

const readsTable = (stmt: Node, table: string) =>
  'SelectStmt' in stmt &&
  (stmt.SelectStmt.fromClause ?? []).some(
    (source) =>
      'RangeVar' in source && source.RangeVar.schemaname === 'demo_merchandise' && source.RangeVar.relname === table,
  );
const probesRole = (targets: readonly Node[]) => {
  const [first] = targets;
  return targets.length === 1 && first !== undefined && 'ResTarget' in first && first.ResTarget.name === 'role';
};

const readsJoinedPage = (statement: Node) =>
  'SelectStmt' in statement && (statement.SelectStmt.fromClause ?? []).some((source) => 'JoinExpr' in source);

/** The one-row probe for prices stored without their gross; this company stores none. */
const probesMissingGross = (statement: Node) =>
  'SelectStmt' in statement &&
  (statement.SelectStmt.fromClause ?? []).some(
    (source) => 'RangeSubselect' in source && source.RangeSubselect.alias?.aliasname === 'missing_gross_probe',
  );

interface StoredHead {
  readonly checkpoint: { readonly status: string } | null;
  readonly revision: number;
}

/** `concurrentWinner` is a first write that commits between this transaction's locked read and its insert. */
const harness = (options: { readonly concurrentWinner?: boolean; readonly initial?: StoredHead } = {}) =>
  Effect.gen(function* makeHarness() {
    let head = options.initial;
    yield* Effect.promise(() => loadModule());
    const statements: Node[] = [];
    let scope = { legalEntityId: '', tenantId: '' };
    const services = yield* Layer.build(
      scriptedPgClientLayer(
        Effect.succeed(
          testSqlConnection((sql, params) => {
            const statement = parseSync(sql).stmts?.[0]?.stmt;
            if (!statement) {
              return Effect.die('Missing statement');
            }
            statements.push(statement);
            if ('TransactionStmt' in statement) {
              return Effect.succeed([]);
            }
            const targets = 'SelectStmt' in statement ? (statement.SelectStmt.targetList ?? []) : [];
            if (probesRole(targets)) {
              return Effect.succeed([{ role: 'ontos_runtime' }]);
            }
            if (installsScope(targets)) {
              scope = { legalEntityId: String(params[1]), tenantId: String(params[0]) };
              return Effect.succeed([
                { legal_entity_id: scope.legalEntityId, role: 'ontos_runtime', tenant_id: scope.tenantId },
              ]);
            }
            if (
              'InsertStmt' in statement &&
              statement.InsertStmt.relation?.schemaname === 'demo_merchandise' &&
              statement.InsertStmt.relation.relname === 'catalog_heads'
            ) {
              if (options.concurrentWinner === true) {
                head = { checkpoint: null, revision: 1 };
              }
              head ??= { checkpoint: null, revision: 0 };
              return Effect.succeed([]);
            }
            if (readsJoinedPage(statement)) {
              // Empty storefront page with count and head in its own snapshot. The relation arrays of its missing product
              // are empty, not null, as PostgreSQL aggregates them.
              return Effect.succeed([
                {
                  head: { homepageFeaturedProductIds: [], revision: 0 },
                  ...Object.fromEntries(
                    targets
                      .slice(1, -2)
                      .map((target, i) => [
                        `column${i}`,
                        'ResTarget' in target && ['tier_rows', 'variant_rows'].includes(target.ResTarget.name ?? '')
                          ? []
                          : null,
                      ]),
                  ),
                  taxRates: null,
                  total: 0,
                },
              ]);
            }
            if (readsTable(statement, 'catalog_heads')) {
              // Values mode follows SELECT order: aiChanges, bootstrapCheckpoint, homepageFeaturedProductIds, revision,
              // storefrontCatalogSettings, taxRates.
              return Effect.succeed(
                head === undefined
                  ? []
                  : [
                      {
                        aiChanges: null,
                        bootstrapCheckpoint: head.checkpoint,
                        homepageFeaturedProductIds: [],
                        revision: head.revision,
                        storefrontCatalogSettings: {},
                        taxRates: null,
                      },
                    ],
              );
            }
            if (probesMissingGross(statement)) {
              return Effect.succeed([{ tiered: false, untiered: false }]);
            }
            if (['products', 'product_variants', 'price_tiers'].some((table) => readsTable(statement, table))) {
              return Effect.succeed([]);
            }
            return Effect.die(`Unexpected SQL: ${sql}`);
          }),
        ),
      ).pipe(Layer.provide(Reactivity.layer)),
    );
    const db = yield* makeWithDefaults({ relations: merchandiseRelations }).pipe(
      Effect.provideService(PgClient.PgClient, Context.get(services, PgClient.PgClient)),
    );
    return { db, head: () => head, statements };
  });

const store = { legalEntityId: randomUUID(), tenantId: randomUUID() };
const headInserts = (statements: readonly Node[]) =>
  statements.flatMap((stmt) =>
    'InsertStmt' in stmt && stmt.InsertStmt.relation?.relname === 'catalog_heads' ? [stmt.InsertStmt] : [],
  );
const lockedReads = (statements: readonly Node[]) =>
  statements.filter(
    (stmt) =>
      readsTable(stmt, 'catalog_heads') &&
      'SelectStmt' in stmt &&
      (stmt.SelectStmt.lockingClause ?? []).some(
        (clause) => 'LockingClause' in clause && clause.LockingClause.strength === 'LCS_FORUPDATE',
      ),
  );

it.effect('a search reads the head, page and its leaf evidence in one nonlocking statement', () =>
  Effect.gen(function* searchSnapshot() {
    for (const q of ['needle', '   ']) {
      const { db, statements } = yield* harness();
      const page = yield* db.transaction((tx) => storefrontProducts(tx, store, { query: { fields: 'card', q } }));
      expect(page.total).toBe(0);
      const reads = statements.filter((stmt) => 'SelectStmt' in stmt);
      expect(reads).toHaveLength(1);
      expect(reads[0]?.SelectStmt.lockingClause).toBeUndefined();
      expect(JSON.stringify(reads[0]).includes('originalPriceMinor')).toBe(q === 'needle');
      expect(headInserts(statements)).toHaveLength(0);
    }
  }),
);

it.effect('creates a missing head at revision 0 inside the write, then holds its lock', () =>
  Effect.gen(function* firstWrite() {
    const { db, head, statements } = yield* harness();
    const locked = yield* db.transaction((tx) => lockHeadForWrite(tx, store));
    expect(locked).toEqual(EMPTY_CATALOG_HEAD);
    expect(head()).toEqual({ checkpoint: null, revision: 0 });
    expect(headInserts(statements)).toHaveLength(1);
    expect(headInserts(statements)[0]?.onConflictClause).toMatchObject({
      action: 'ONCONFLICT_NOTHING',
      infer: { indexElems: [{ IndexElem: { name: 'tenant_id' } }, { IndexElem: { name: 'legal_entity_id' } }] },
    });
    expect(lockedReads(statements)).toHaveLength(2);
  }),
);

it.effect('locks an existing head exactly as before, without an insert', () =>
  Effect.gen(function* existingHead() {
    const { db, statements } = yield* harness({ initial: { checkpoint: null, revision: 7 } });
    const locked = yield* db.transaction((tx) => lockHeadForWrite(tx, store));
    expect(locked.revision).toBe(7);
    expect(headInserts(statements)).toEqual([]);
    expect(lockedReads(statements)).toHaveLength(1);
  }),
);

it.effect('answers the concurrent winner when another first write committed in between', () =>
  Effect.gen(function* lostRace() {
    const { db } = yield* harness({ concurrentWinner: true });
    const locked = yield* db.transaction((tx) => lockHeadForWrite(tx, store));
    expect(locked.revision).toBe(1);
  }),
);

it.effect('never treats an unfinished import as empty and never inserts over it', () =>
  Effect.gen(function* unverified() {
    const { db, statements } = yield* harness({ initial: { checkpoint: { status: 'IMPORTING' }, revision: 0 } });
    const exit = yield* db.transaction((tx) => lockHeadForWrite(tx, store)).pipe(Effect.exit);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(headInserts(statements)).toEqual([]);
  }),
);

it.effect('lets search consult the index for a company without a head, but not for an unfinished import', () =>
  Effect.gen(function* searchPublication() {
    const scope: OperationalScope = {
      ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
        authBindingId: randomUUID(),
        authContextRef: 'session:absent-head-search',
        authMethod: 'session',
        ...store,
        principalId: randomUUID(),
      })),
      correlationId: 'absent-head-search',
    };
    const absent = yield* harness();
    expect(Exit.isSuccess(yield* assertMerchandiseSearchPublished(absent.db, scope).pipe(Effect.exit))).toBe(true);
    const importing = yield* harness({ initial: { checkpoint: { status: 'IMPORTING' }, revision: 0 } });
    expect(Exit.isFailure(yield* assertMerchandiseSearchPublished(importing.db, scope).pipe(Effect.exit))).toBe(true);
    expect(absent.head()).toBeUndefined();
  }),
);

const createCategoryAt = (expectedRevision: number) =>
  Schema.decodeSync(MerchandiseCommandPayloadSchema)({
    command: { _tag: 'CreateCategory', id: 'nova', name: 'Nová kategorie', parentId: null, slug: 'nova' },
    expectedRevision,
  });

/** One owner write transaction in `company`, stopping at the head: the scripted catalog holds nothing else. */
const writeOnHead = (
  db: Effect.Success<ReturnType<typeof harness>>['db'],
  company: { readonly legalEntityId: string; readonly tenantId: string },
  expectedRevision: number,
) =>
  db.transaction((tx) =>
    Effect.gen(function* ownerWrite() {
      const scope: OperationalScope = {
        ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
          authBindingId: randomUUID(),
          authContextRef: 'session:absent-head-write',
          authMethod: 'session',
          ...company,
          principalId: randomUUID(),
        })),
        correlationId: 'absent-head-write',
      };
      const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
      const resourceId = randomUUID();
      const payload = createCategoryAt(expectedRevision);
      const services = yield* persistenceService(scoped, {
        prepared: { actionInvocationId: resourceId, payload, tax: { fetched: TEST_FETCHED_TAX, refused: false } },
        scope,
      });
      return yield* services.apply(payload.command, expectedRevision, resourceId);
    }),
  );

it.effect('refuses the losing first write with the revision conflict problem, not an unavailable error', () =>
  Effect.gen(function* conflictProblem() {
    const { db } = yield* harness({ concurrentWinner: true });
    const failure = yield* writeOnHead(db, store, 0).pipe(Effect.flip);
    expect(Schema.is(MerchandiseRevisionConflict)(failure)).toBe(true);
  }),
);

it.effect('keeps the playground import in charge of creating its own head', () =>
  Effect.gen(function* playground() {
    const { db, head, statements } = yield* harness();
    const exit = yield* writeOnHead(db, { legalEntityId: PLAYGROUND_COMPANY, tenantId: PLAYGROUND_TENANT }, 0).pipe(
      Effect.exit,
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(headInserts(statements)).toEqual([]);
    expect(head()).toBeUndefined();
  }),
);

const uploadOnHead = (
  db: Effect.Success<ReturnType<typeof harness>>['db'],
  authMethod: 'api_key' | 'session',
  expectedRevision: number,
) =>
  db.transaction((tx) =>
    Effect.gen(function* uploadWrite() {
      const scope: OperationalScope = {
        ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
          authBindingId: randomUUID(),
          authContextRef: `${authMethod}:source-gallery-revision`,
          authMethod,
          ...store,
          principalId: randomUUID(),
        })),
        correlationId: 'source-gallery-revision',
      };
      const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
      const resourceId = randomUUID();
      const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({
        command: {
          _tag: 'ChangeProductImages',
          change: {
            _tag: 'Upload',
            image: { filename: 'proof.png', full: { contentBase64: 'iVBORw0KGgo=' } },
          },
          id: 'product-1',
        },
        expectedRevision,
      });
      const services = yield* persistenceService(scoped, {
        prepared: {
          actionInvocationId: resourceId,
          payload,
          tax: { fetched: Option.getOrUndefined(Option.none()), refused: false },
        },
        scope,
      });
      return yield* services.apply(payload.command, expectedRevision, resourceId);
    }),
  );

it.effect('rejects a source Upload at the locked head before any gallery read or asset write', () =>
  Effect.gen(function* staleSourceUpload() {
    const { db, statements } = yield* harness({ initial: { checkpoint: null, revision: 7 } });
    // A new invocation id cannot turn the same stale source write into another asset.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failure = yield* uploadOnHead(db, 'api_key', 6).pipe(Effect.flip);
      expect(Schema.is(MerchandiseRevisionConflict)(failure)).toBe(true);
    }
    expect(lockedReads(statements)).toHaveLength(2);
    expect(statements.some((stmt) => readsTable(stmt, 'products'))).toBe(false);
    expect(statements.some((stmt) => 'InsertStmt' in stmt || 'UpdateStmt' in stmt || 'DeleteStmt' in stmt)).toBe(false);
  }),
);

for (const [authMethod, expectedRevision] of [
  ['api_key', 7],
  ['session', 6],
] as const) {
  it.effect(`${authMethod} Upload at revision ${expectedRevision} reaches the current product gallery`, () =>
    Effect.gen(function* allowedGalleryRead() {
      const { db, statements } = yield* harness({ initial: { checkpoint: null, revision: 7 } });
      const failure = yield* uploadOnHead(db, authMethod, expectedRevision).pipe(Effect.flip);
      // The empty scripted catalog has no product: matching source revisions and stale staff uploads still reach it.
      expect(Schema.is(MerchandiseNotFound)(failure)).toBe(true);
      expect(lockedReads(statements)).toHaveLength(1);
      expect(statements.some((stmt) => readsTable(stmt, 'products'))).toBe(true);
    }),
  );
}
