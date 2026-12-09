import {
  startGatewayAssertionRedemptionCleanup,
  recoverSqlTransactionError,
  DatabaseConfig,
  GatewayAssertionRedemptionService,
  GatewayAssertionRedemptionUnavailableError,
  GatewayAssertionReplayError,
  configureDatabasePool,
  openDatabaseClient,
} from '@app/core-runtime';
import type {
  DatabasePoolDeadlines,
  GatewayAssertionRedemption,
  GatewayAssertionRedemptionInput,
} from '@app/core-runtime';
import { GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS } from '@app/shared-contracts';
import type { PgClient } from '@effect/sql-pg';
import { defineRelations, lt } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import type { EffectPgDatabase } from 'drizzle-orm/effect-postgres';
import type { Scope } from 'effect';
import { Clock, Context, DateTime, Duration, Effect, Layer, Redacted } from 'effect';
import type { Reactivity } from 'effect/reactivity';
import type { SqlClient } from 'effect/sql';

import { inventoryGatewayAssertionRedemptions as gatewayAssertionRedemptions } from '../database/schema.ts';

const inventoryGatewayAssertionRedemptionRelations = defineRelations({ gatewayAssertionRedemptions });

export type InventoryGatewayAssertionRedemptionDatabaseExecutor = EffectPgDatabase<
  typeof inventoryGatewayAssertionRedemptionRelations
>;

class InventoryGatewayAssertionRedemptionDatabase extends Context.Service<
  InventoryGatewayAssertionRedemptionDatabase,
  { readonly executor: InventoryGatewayAssertionRedemptionDatabaseExecutor }
>()('@app/inventory/auth/gateway-assertion-redemption-runtime/InventoryGatewayAssertionRedemptionDatabase') {}

const replayError = () =>
  new GatewayAssertionReplayError({
    reason: 'The Bearer assertion is no longer usable',
  });

const unavailableError = (cause?: unknown) => {
  const error = new GatewayAssertionRedemptionUnavailableError({
    reason: 'Bearer assertion redemption is unavailable',
  });
  return cause === undefined
    ? error
    : Object.defineProperty(error, 'cause', {
        configurable: false,
        enumerable: false,
        value: cause,
        writable: false,
      });
};

const REDEMPTION_TIMEOUT = Duration.seconds(5);

const redeemAssertion = (
  executor: InventoryGatewayAssertionRedemptionDatabaseExecutor,
  input: GatewayAssertionRedemptionInput,
  expiresAt: Date,
) =>
  executor
    .insert(gatewayAssertionRedemptions)
    .values({
      audience: input.audience,
      expiresAt,
      issuer: input.issuer,
      jti: input.jti,
    })
    .onConflictDoNothing()
    .returning({ jti: gatewayAssertionRedemptions.jti });

const makeGatewayAssertionRedemption = (
  executor: InventoryGatewayAssertionRedemptionDatabaseExecutor,
): GatewayAssertionRedemption => ({
  consume: Effect.fn('InventoryGatewayAssertionRedemption.consume')(function* consumeGatewayAssertionEffect(
    input: GatewayAssertionRedemptionInput,
  ) {
    const nowEpochMs = yield* Clock.currentTimeMillis;
    // Verification can finish after its captured clock passes the assertion's skew window.
    // Reject without modifying the durable replay evidence.
    if (input.expiresAtEpochSeconds + GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS <= Math.floor(nowEpochMs / 1000)) {
      return yield* replayError();
    }
    const expiresAt = DateTime.toDateUtc(DateTime.makeUnsafe(input.expiresAtEpochSeconds * 1000));
    const inserted = yield* redeemAssertion(executor, input, expiresAt).pipe(
      recoverSqlTransactionError,
      Effect.mapError(unavailableError),
      Effect.timeoutOrElse({
        duration: REDEMPTION_TIMEOUT,
        orElse: () => Effect.fail(unavailableError()),
      }),
    );
    if (inserted.length !== 1) {
      return yield* replayError();
    }
    return yield* Effect.void;
  }),
});

type ContextServiceContract<Service> =
  Service extends Context.Key<infer _Identifier, infer Contract> ? Contract : never;

const makeGatewayAssertionRedemptionPgClient = Effect.fn('InventoryGatewayAssertionRedemptionDatabase.client')(
  function* makeGatewayAssertionRedemptionPgClientEffect(
    configuration: ContextServiceContract<typeof DatabaseConfig> & {
      readonly maxConnections?: number;
      readonly poolDeadlines?: Partial<DatabasePoolDeadlines>;
    },
  ): Effect.fn.Return<
    PgClient.PgClient & SqlClient.SqlClient,
    GatewayAssertionRedemptionUnavailableError,
    Scope.Scope | Reactivity.Reactivity
  > {
    const poolConfiguration = yield* configureDatabasePool(
      Redacted.make(configuration.connectionString),
      configuration.poolDeadlines,
      configuration.maxConnections,
    ).pipe(Effect.mapError((error) => unavailableError(error)));
    return yield* openDatabaseClient(poolConfiguration).pipe(Effect.mapError(unavailableError));
  },
);

/** The redemption store's own configured pool; the composition root binds it as the store's PgClient. */
export const gatewayAssertionRedemptionPgClient = DatabaseConfig.pipe(
  Effect.flatMap((configuration) => makeGatewayAssertionRedemptionPgClient(configuration)),
);

export const GatewayAssertionRedemptionDatabaseLive = Layer.effect(
  InventoryGatewayAssertionRedemptionDatabase,
  makeWithDefaults({ relations: inventoryGatewayAssertionRedemptionRelations }).pipe(
    Effect.map((executor) => ({ executor })),
  ),
);

export const GatewayAssertionRedemptionLive = Layer.effect(
  GatewayAssertionRedemptionService,
  Effect.gen(function* makeRedemptionWithCleanup() {
    const { executor } = yield* InventoryGatewayAssertionRedemptionDatabase;
    yield* startGatewayAssertionRedemptionCleanup('inventory', GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS, (expiredBefore) =>
      executor
        .delete(gatewayAssertionRedemptions)
        .where(lt(gatewayAssertionRedemptions.expiresAt, expiredBefore))
        .pipe(Effect.asVoid, Effect.mapError(unavailableError)),
    );
    return makeGatewayAssertionRedemption(executor);
  }),
);
