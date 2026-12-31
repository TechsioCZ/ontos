import {
  DatabaseConfig,
  DatabaseConnectionError,
  OwnerDatabasePool,
  configureDatabasePool,
  observeDatabasePool,
  openDatabaseClient,
} from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { and, asc, defineRelations, eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import type { EffectPgDatabase } from 'drizzle-orm/effect-postgres';
import { Context, Effect, Layer, Redacted } from 'effect';
import { finalCartCandidates, populationCartHeads, populationCartVersions } from './schema.ts';

/*
 * The Cart's own connection for its worker process (#1978): the protected scopes of one Cart are read by it under the
 * Tenant and Legal Entity the Privacy measure names, through the same transaction-local settings an Action installs, so
 * row-level security binds the worker exactly as it binds a request. Requests use Core's transaction and never this.
 */

const unavailable = <Cause>(cause: Cause) =>
  new DatabaseConnectionError({ cause, reason: 'Commerce Cart database initialization failed' });

const cartRelations = defineRelations({ finalCartCandidates, populationCartHeads, populationCartVersions });

export type CartDatabaseExecutor = EffectPgDatabase<typeof cartRelations>;
/** One transaction of the Cart's own connection. */
export type CartDatabaseTransaction = Parameters<Parameters<CartDatabaseExecutor['transaction']>[0]>[0];

export class CartDatabase extends Context.Service<CartDatabase, { readonly executor: CartDatabaseExecutor }>()(
  '@app/commerce-cart/database/client/CartDatabase',
) {}

export const CartPgClientLive = Layer.effect(
  PgClient.PgClient,
  Effect.gen(function* cartPgClient() {
    const configuration = yield* DatabaseConfig;
    const pool = yield* OwnerDatabasePool;
    const poolConfiguration = yield* configureDatabasePool(Redacted.make(configuration.connectionString), pool).pipe(
      Effect.mapError(unavailable),
    );
    const client = yield* openDatabaseClient(poolConfiguration).pipe(Effect.mapError(unavailable));
    yield* observeDatabasePool(pool)(client.poolStats);
    return client;
  }),
);

export const CartDatabaseLive = Layer.effect(
  CartDatabase,
  makeWithDefaults({ relations: cartRelations }).pipe(Effect.map((executor) => ({ executor }))),
);

/** Installs the Tenant and Legal Entity on the transaction, as an Action's scope install does, then runs the phase. */
export const inCartScope = <Value, Failure, Requirements>(
  database: typeof CartDatabase.Service,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  phase: (transaction: CartDatabaseTransaction) => Effect.Effect<Value, Failure, Requirements>,
) =>
  database.executor.transaction(
    Effect.fn('CartDatabase.inScope')(function* runInScope(transaction) {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${scope.tenantId}, true), set_config('ontos.legal_entity_id', ${scope.legalEntityId}, true)`,
        'objects',
      );
      return yield* phase(transaction);
    }),
  );

/** The most Legal Entities one Tenant's sweep tick lists; a Tenant with more is swept over the following ticks. */
export const SWEEP_LEGAL_ENTITY_LIMIT = 500;

/**
 * The Legal Entities of one Tenant that hold an OPEN Cart, read under the Tenant alone: the population heads and versions
 * are readable across the Legal Entities of one Tenant by their own policies and by nothing wider, so this names no Cart
 * content and reaches no other Tenant. It only says which Legal Entities the sweep Action is then run for.
 */
export const legalEntitiesWithOpenCarts = (database: typeof CartDatabase.Service, tenantId: string) =>
  database.executor.transaction(
    Effect.fn('CartDatabase.legalEntitiesWithOpenCarts')(function* listLegalEntities(transaction) {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
        'objects',
      );
      const rows = yield* transaction
        .selectDistinct({ legalEntityId: populationCartHeads.legalEntityId })
        .from(populationCartHeads)
        .innerJoin(
          populationCartVersions,
          and(
            eq(populationCartVersions.tenantId, populationCartHeads.tenantId),
            eq(populationCartVersions.cartId, populationCartHeads.cartId),
            eq(populationCartVersions.revisionId, populationCartHeads.revisionId),
          ),
        )
        .where(and(eq(populationCartHeads.tenantId, tenantId), eq(populationCartVersions.status, 'OPEN')))
        .orderBy(asc(populationCartHeads.legalEntityId))
        .limit(SWEEP_LEGAL_ENTITY_LIMIT);
      return rows.map(({ legalEntityId }) => legalEntityId);
    }),
  );
