import { GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS } from '@app/shared-contracts';
import { recoverSqlTransactionError } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Clock, Context, DateTime, Duration, Effect, Layer, Schema } from 'effect';

import { AuthDatabase } from './db/client.ts';
import { gatewayRelayExchanges } from './db/schema.ts';
import type { AuthDatabaseExecutor } from './db/types.ts';

import { GatewayDelegationExchangeReplay } from './gateway-delegation-exchange-replay.ts';
import { GatewayDelegationExchangeUnavailable } from './gateway-delegation-exchange-unavailable.ts';

export { GatewayDelegationExchangeReplay } from './gateway-delegation-exchange-replay.ts';
export { GatewayDelegationExchangeUnavailable } from './gateway-delegation-exchange-unavailable.ts';

export interface GatewayDelegationExchangeInput {
  readonly exchangeId: string;
  readonly expiresAtEpochSeconds: number;
  readonly requestFingerprint: string;
  readonly sourceJti: string;
}

const exchangeInputSchema = Schema.Struct({
  exchangeId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('GatewayDelegationExchangeId')),
  expiresAtEpochSeconds: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  requestFingerprint: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  sourceJti: Schema.String.check(Schema.isUUID()),
});

export class GatewayDelegationExchangeLedger extends Context.Service<
  GatewayDelegationExchangeLedger,
  {
    readonly reserve: (
      input: GatewayDelegationExchangeInput,
    ) => Effect.Effect<void, GatewayDelegationExchangeReplay | GatewayDelegationExchangeUnavailable>;
  }
>()('@app/shell-super-app/api/auth/gateway-delegation-exchanges.service/GatewayDelegationExchangeLedger') {}

const unavailable = (cause: unknown) =>
  new GatewayDelegationExchangeUnavailable({ cause, reason: 'Gateway exchange persistence is unavailable' });
const replay = () =>
  new GatewayDelegationExchangeReplay({ reason: 'Gateway exchange has already been reserved or expired' });

/** Authentication mechanics only: no token, credential, business payload or permission decision is stored. */
export const makeGatewayDelegationExchangeLedger = (
  executor: Pick<AuthDatabaseExecutor, 'execute'>,
): typeof GatewayDelegationExchangeLedger.Service => ({
  reserve: Effect.fn('GatewayDelegationExchangeLedger.reserve')(function* reserve(
    input: GatewayDelegationExchangeInput,
  ) {
    const decoded = yield* Schema.decodeEffect(exchangeInputSchema)(input).pipe(Effect.mapError(unavailable));
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.succeed(decoded).pipe(
      Effect.filterOrFail(
        (exchange) => Duration.toMillis(Duration.seconds(exchange.expiresAtEpochSeconds)) > now,
        replay,
      ),
    );
    // The verifier can still accept a proof within clock skew. Keep its replay slot throughout that interval.
    const cleanupBefore = DateTime.toDateUtc(
      DateTime.makeUnsafe(now - Duration.toMillis(Duration.seconds(GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS))),
    );
    const expiresAt = Duration.seconds(decoded.expiresAtEpochSeconds).pipe(
      Duration.toMillis,
      DateTime.makeUnsafe,
      DateTime.toDateUtc,
    );
    // One statement claims the slot and removes expired ones: the unique (source_jti, exchange_id) index alone decides
    // the claim. The cleanup takes no row lock of its own: `FOR UPDATE` needs a right to update that no ledger role has.
    const inserted = yield* executor
      .execute(
        sql`
        with expired as (
          delete from ${gatewayRelayExchanges}
          where (source_jti, exchange_id) in (
            select source_jti, exchange_id from ${gatewayRelayExchanges}
            where expires_at < ${cleanupBefore}
            order by expires_at limit 256
          )
        )
        insert into ${gatewayRelayExchanges} (source_jti, exchange_id, request_fingerprint, expires_at)
        values (${decoded.sourceJti}, ${decoded.exchangeId}, ${decoded.requestFingerprint}, ${expiresAt})
        on conflict (source_jti, exchange_id) do nothing
        returning exchange_id
      `,
        'objects',
      )
      .pipe(recoverSqlTransactionError, Effect.mapError(unavailable));
    yield* Effect.succeed(inserted).pipe(Effect.filterOrFail((rows) => rows.length === 1, replay));
  }),
});

export const GatewayDelegationExchangeLedgerLive = Layer.effect(
  GatewayDelegationExchangeLedger,
  Effect.gen(function* delegationLedger() {
    const database = yield* AuthDatabase;
    return makeGatewayDelegationExchangeLedger(database.executor);
  }),
);
