import {
  TrustedPrincipalContextSchema,
  findPostgresFailure,
  loadDatabaseConnectionPair,
  DATABASE_POOLS,
} from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Duration, Effect, Layer, Option, Schedule, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';

import {
  contentRevisions,
  contentVariants,
  contents,
  externalHostEvents,
  externalHosts,
  publicationEvents,
  selectionEvents,
  useSelections,
} from '../../src/database/schema.ts';
import { contentAuthoringService } from '../../src/services/content-authoring.service.ts';
import { contentChangeFeed } from '../../src/services/content-change-feed.service.ts';

export const nativeServices = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer);
export const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

export const principalId = '00000000-0000-4000-8000-0000000000c1';

type PostgresFailureInput = Parameters<typeof findPostgresFailure>[0];
export const sqlStateOf = (failure: PostgresFailureInput) =>
  Option.match(findPostgresFailure(failure), { onNone: () => 'none', onSome: ({ code }) => code });

const LOCK_NOT_AVAILABLE = '55P03';

type RawTransaction = Parameters<
  Parameters<Effect.Success<ReturnType<typeof makeCoreDatabase>>['executor']['transaction']>[0]
>[0];

/** What the raw statements of these tests return: nothing, or the id of each touched row. */
export interface ReturnedRow {
  readonly id?: string;
  readonly [column: string]: string | undefined;
}

const scopeFor = (tenantId: string) =>
  Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:content-persistence-tests:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }).pipe(
    Effect.map((principal) => ({ ...principal, correlationId: 'content-persistence-tests' })),
    Effect.orDie,
  );

/** The authoring services of one Tenant transaction, under the system scope these tests run as. */
export const authoringServicesIn = (transaction: ScopedTransactionExecutor) =>
  scopeFor(transaction.scope.tenantId).pipe(Effect.flatMap((scope) => contentAuthoringService(transaction, scope)));

/**
 * The Content tables as the runtime role sees them: one connection pool as `ontos_runtime`, every program in one Core
 * transaction with the Tenant installed by Core's own scoped-transaction installer, so row-level security and the
 * executor are the production ones. `owner` is the administrator connection that owns the tables.
 */
// Content serves from the shared runtime database identity and enrolls no owner-specific one.
const contentDatabaseIdentities = defineDatabaseIdentityEnrollment([]);

export const makeContentDatabase = Effect.fn('ContentTest.database')(function* contentDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const inTenant = <Value, Failure, Requirements>(
    tenantId: string,
    program: (
      transaction: ScopedTransactionExecutor,
      raw: RawTransaction,
    ) => Effect.Effect<Value, Failure, Requirements>,
  ) =>
    runtime.executor.transaction(
      Effect.fn('ContentTest.inTenant')(function* inTenantTransaction(raw) {
        const scoped = yield* installOperationalScope(raw, yield* scopeFor(tenantId), contentDatabaseIdentities);
        return yield* program(scoped, raw);
      }),
    );
  /** One statement as the runtime role inside the Tenant scope. */
  const runtimeStatement = (tenantId: string, statement: SQL) =>
    inTenant(tenantId, (_scoped, raw) => raw.execute<ReturnedRow>(statement, 'objects'));
  /** One statement as the runtime role with no Tenant scope installed. */
  const unscopedStatement = (statement: SQL) =>
    runtime.executor.transaction((raw) => raw.execute<ReturnedRow>(statement, 'objects'));
  const ownerStatement = (statement: SQL) => owner.executor.execute<ReturnedRow>(statement, 'objects');
  /** One committing transaction as the table owner, so a test can hold a lock against a reader and then write. */
  const inOwnerTransaction = <Value, Failure, Requirements>(
    program: (raw: RawTransaction) => Effect.Effect<Value, Failure, Requirements>,
  ) => owner.executor.transaction(program);
  /**
   * One statement as the table owner in a transaction that never commits, so a missing guard destroys nothing. It takes
   * every table lock first and without waiting, trying again while another test writes, so it cannot deadlock.
   */
  const ownerAttempt = (statement: SQL) =>
    owner.executor
      .transaction((raw) =>
        raw
          .execute(
            sql`lock table content.content, content.content_variant, content.content_revision, content.change_position,
              content.content_change, content.publication_event, content.use_selection, content.selection_event,
              content.external_host, content.external_host_event in access exclusive mode nowait`,
          )
          .pipe(Effect.andThen(raw.execute(statement)), Effect.andThen(Effect.fail('rolled-back' as const))),
      )
      .pipe(
        Effect.retry({
          schedule: Schedule.spaced(Duration.millis(20)),
          times: 500,
          while: (failure) => failure !== 'rolled-back' && sqlStateOf(failure) === LOCK_NOT_AVAILABLE,
        }),
      );
  /** Waits until some other transaction is blocked on a lock of this table. */
  const blockedOn = (table: string) =>
    ownerStatement(sql`select 1 from pg_locks where relation = ${table}::regclass and not granted`).pipe(
      Effect.repeat({ schedule: Schedule.spaced(Duration.millis(20)), times: 500, until: (rows) => rows.length > 0 }),
      Effect.flatMap((rows) => (rows.length > 0 ? Effect.void : Effect.die(`Nothing waited for ${table}`))),
    );
  /** Waits until some other transaction is blocked on a lock the backend of this process id holds. */
  const waitedFor = (backend: string) =>
    ownerStatement(sql`select 1 from pg_stat_activity where ${backend}::int = any(pg_blocking_pids(pid))`).pipe(
      Effect.repeat({ schedule: Schedule.spaced(Duration.millis(20)), times: 500, until: (rows) => rows.length > 0 }),
      Effect.flatMap((rows) => (rows.length > 0 ? Effect.void : Effect.die(`Nothing waited for backend ${backend}`))),
    );
  return {
    blockedOn,
    inOwnerTransaction,
    inTenant,
    ownerAttempt,
    ownerStatement,
    runtimeStatement,
    unscopedStatement,
    waitedFor,
  };
});

export type ContentTestDatabase = Effect.Success<ReturnType<typeof makeContentDatabase>>;

/** One row of every business table of one Tenant, written through the runtime role. */
export const seedTenant = Effect.fn('ContentTest.seedTenant')(function* seed(database: ContentTestDatabase) {
  const tenantId = yield* nextId;
  const host = 'example.com';
  const ids = {
    contentId: yield* nextId,
    otherRevisionId: yield* nextId,
    otherVariantId: yield* nextId,
    revisionId: yield* nextId,
    tenantId,
    variantId: yield* nextId,
  };
  yield* database.inTenant(tenantId, (transaction) =>
    Effect.gen(function* write() {
      yield* transaction.insert(contents).values({
        createdByPrincipalId: principalId,
        id: ids.contentId,
        internalName: 'About us',
        kind: 'PAGE',
        tenantId,
      });
      yield* transaction.insert(contentVariants).values([
        { contentId: ids.contentId, id: ids.variantId, language: 'cs', scopeKind: 'TENANT', tenantId },
        { contentId: ids.contentId, id: ids.otherVariantId, language: 'en', scopeKind: 'TENANT', tenantId },
      ]);
      yield* transaction.insert(contentRevisions).values([
        {
          authorPrincipalId: principalId,
          document: { title: 'O nás' },
          id: ids.revisionId,
          sequence: 1,
          tenantId,
          variantId: ids.variantId,
        },
        {
          authorPrincipalId: principalId,
          document: { title: 'About us' },
          id: ids.otherRevisionId,
          sequence: 1,
          tenantId,
          variantId: ids.otherVariantId,
        },
      ]);
      const published = yield* contentChangeFeed(transaction).record({
        contentId: ids.contentId,
        kind: 'PUBLICATION_CHANGED',
        revisionId: ids.revisionId,
        variantId: ids.variantId,
      });
      yield* transaction.insert(publicationEvents).values({
        changePosition: published,
        kind: 'PUBLISHED',
        principalId,
        revisionId: ids.revisionId,
        tenantId,
        variantId: ids.variantId,
      });
      yield* transaction.insert(useSelections).values({
        choice: 'VARIANT',
        language: 'cs',
        targetKind: 'TENANT',
        tenantId,
        useKey: 'about-us',
        variantId: ids.variantId,
      });
      const selected = yield* contentChangeFeed(transaction).record({
        contentId: ids.contentId,
        kind: 'SELECTION_CHANGED',
        language: 'cs',
        storefrontApplicationId: null,
        target: { kind: 'TENANT' },
        useKey: 'about-us',
        variantId: ids.variantId,
      });
      yield* transaction.insert(selectionEvents).values({
        changePosition: selected,
        language: 'cs',
        newChoice: 'VARIANT',
        newVariantId: ids.variantId,
        previousChoice: 'UNSET',
        principalId,
        targetKind: 'TENANT',
        tenantId,
        useKey: 'about-us',
      });
      yield* transaction.insert(externalHosts).values({ allowed: true, host, tenantId });
      const allowed = yield* contentChangeFeed(transaction).record({ host, kind: 'EXTERNAL_DOMAIN_CHANGED' });
      yield* transaction
        .insert(externalHostEvents)
        .values({ allowed: true, changePosition: allowed, host, principalId, tenantId });
    }),
  );
  return ids;
});
