import {
  GatewayAssertionRedemptionService,
  GatewayAssertionRedemptionUnavailableError,
  GatewayAssertionReplayError,
  recoverSqlTransactionError,
} from '@app/core-runtime';
import type { GatewayAssertionRedemption, GatewayAssertionRedemptionInput } from '@app/core-runtime';
import { GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS } from '@app/shared-contracts';
import { sql } from 'drizzle-orm';
import { Clock, DateTime, Duration, Effect, Layer } from 'effect';

import { AuthDatabase } from './db/client.ts';
import { gatewayAssertionRedemptions } from './db/schema.ts';
import type { AuthDatabaseExecutor } from './db/types.ts';
import { REDEMPTION_TIMEOUT, startReplayLedgerCleanup } from './replay-ledger-cleanup.service.ts';

const replayError = () => new GatewayAssertionReplayError({ reason: 'The Bearer assertion is no longer usable' });
const unavailableError = (cause?: unknown) => {
  const error = new GatewayAssertionRedemptionUnavailableError({
    reason: 'Bearer assertion redemption is unavailable',
  });
  return cause === undefined
    ? error
    : Object.defineProperty(error, 'cause', { configurable: false, enumerable: false, value: cause, writable: false });
};

/**
 * The single-use redemption of a delegated assertion the Shell host itself receives (the Core operations it hosts for
 * a module, #1443). The `(issuer, audience, jti)` identity is consumed before the operation runs; a second redemption,
 * an expired assertion and a store that cannot answer are each a refusal, never a pass. Authentication mechanics only:
 * no token, principal, tenant or business payload is stored.
 */
export const makeShellGatewayAssertionRedemption = (
  executor: Pick<AuthDatabaseExecutor, 'execute'>,
): GatewayAssertionRedemption => ({
  consume: Effect.fn('ShellGatewayAssertionRedemption.consume')(function* consume(
    input: GatewayAssertionRedemptionInput,
  ) {
    const nowEpochMs = yield* Clock.currentTimeMillis;
    const acceptanceDeadlineMs = Duration.toMillis(
      Duration.seconds(input.expiresAtEpochSeconds + GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS),
    );
    // Verification can finish after its captured clock passes the assertion's skew window. Reject before the cleanup
    // can delete this assertion's existing replay evidence.
    if (acceptanceDeadlineMs <= nowEpochMs) {
      return yield* replayError();
    }
    const expiresAt = DateTime.toDateUtc(DateTime.makeUnsafe(input.expiresAtEpochSeconds * 1000));
    // The unique (issuer, audience, jti) index alone decides the claim. Expired evidence is removed in the background
    // (`startReplayLedgerCleanup`), so a claim never waits for a cleanup or fails with it.
    const inserted = yield* executor
      .execute(
        sql`
        insert into ${gatewayAssertionRedemptions} (issuer, audience, jti, expires_at)
        values (${input.issuer}, ${input.audience}, ${input.jti}, ${expiresAt})
        on conflict do nothing
        returning jti
      `,
        'objects',
      )
      .pipe(
        recoverSqlTransactionError,
        Effect.mapError(unavailableError),
        Effect.timeoutOrElse({ duration: REDEMPTION_TIMEOUT, orElse: () => Effect.fail(unavailableError()) }),
      );
    // A claim that only completed after the assertion stopped being acceptable is not a pass.
    const redeemedAtMs = yield* Clock.currentTimeMillis;
    if (inserted.length !== 1 || acceptanceDeadlineMs <= redeemedAtMs) {
      return yield* replayError();
    }
    return yield* Effect.void;
  }),
});

export const ShellGatewayAssertionRedemptionLive = Layer.effect(
  GatewayAssertionRedemptionService,
  Effect.gen(function* shellRedemption() {
    const { executor } = yield* AuthDatabase;
    yield* startReplayLedgerCleanup(executor, 'assertions');
    return makeShellGatewayAssertionRedemption(executor);
  }),
);
