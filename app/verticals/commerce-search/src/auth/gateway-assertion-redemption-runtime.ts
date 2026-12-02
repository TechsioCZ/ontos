import { DatabaseConfig, configureDatabasePool, recoverSqlTransactionError } from '@app/core-runtime';
import {
  GatewayAssertionRedemptionService,
  GatewayAssertionRedemptionUnavailableError,
  GatewayAssertionReplayError,
} from '@app/core-runtime/auth/gateway-assertion-redemption';
import { GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS } from '@app/shared-contracts';
import { PgClient } from '@effect/sql-pg';
import { lt } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Duration, Effect, Layer, Redacted } from 'effect';

import { gatewayAssertionRedemptions } from '../database/schema.ts';

const unavailable = (cause?: unknown) => {
  const error = new GatewayAssertionRedemptionUnavailableError({
    reason: 'Bearer assertion redemption is unavailable',
  });
  return cause === undefined ? error : Object.defineProperty(error, 'cause', { value: Redacted.make(cause) });
};
const replay = () => new GatewayAssertionReplayError({ reason: 'The Bearer assertion is no longer usable' });

const redemptionPgClient = Effect.gen(function* commerceSearchRedemptionPgClient() {
  const configuration = yield* DatabaseConfig;
  const pool = yield* configureDatabasePool(Redacted.make(configuration.connectionString));
  return yield* PgClient.make(pool);
});

export const GatewayAssertionRedemptionDatabaseLive = PgClient.layerFrom(redemptionPgClient);

export const GatewayAssertionRedemptionLive = Layer.effect(
  GatewayAssertionRedemptionService,
  Effect.gen(function* commerceSearchRedemption() {
    const executor = yield* makeWithDefaults();
    return {
      consume: Effect.fn('CommerceSearch.gatewayAssertionRedemption.consume')(function* consume(input) {
        const now = yield* DateTime.now;
        const expiresAt = DateTime.makeUnsafe(Duration.toMillis(Duration.seconds(input.expiresAtEpochSeconds)));
        const skew = Duration.seconds(GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS);
        const expiredBefore = DateTime.subtractDuration(now, skew);
        if (DateTime.Order(expiresAt, expiredBefore) <= 0) {
          return yield* replay();
        }
        const rows = yield* executor
          .transaction(
            Effect.fn('CommerceSearch.gatewayAssertionRedemption.redeem')(function* redeem(transaction) {
              yield* transaction
                .delete(gatewayAssertionRedemptions)
                .where(lt(gatewayAssertionRedemptions.expiresAt, DateTime.toDateUtc(expiredBefore)));
              return yield* transaction
                .insert(gatewayAssertionRedemptions)
                .values({
                  audience: input.audience,
                  expiresAt: DateTime.toDateUtc(expiresAt),
                  issuer: input.issuer,
                  jti: input.jti,
                })
                .onConflictDoNothing()
                .returning({ jti: gatewayAssertionRedemptions.jti });
            }),
          )
          .pipe(
            recoverSqlTransactionError,
            Effect.mapError(unavailable),
            Effect.timeoutOrElse({ duration: Duration.seconds(5), orElse: () => Effect.fail(unavailable()) }),
          );
        if (rows.length !== 1) {
          return yield* replay();
        }
        return yield* Effect.void;
      }),
    };
  }),
);
