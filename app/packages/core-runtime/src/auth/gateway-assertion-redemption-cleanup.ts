import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Duration, Effect, Option, Schedule } from 'effect';
import type { Scope } from 'effect';

import { observeRuntimeJob } from '../observability/runtime-jobs.ts';
import { forkBackgroundWork } from '../runtime/background-work.ts';

import type { GatewayAssertionRedemptionUnavailableError } from './gateway-assertion-redemption-unavailable-error.ts';

/**
 * Replay evidence is pruned by the owner's scoped runtime, not by authentication requests.
 * The ledger's own database says what expired: the clock of this process ahead of it would remove evidence of an
 * assertion the database still accepts, and so admit it twice. Failed cleanup retains evidence and retries next minute; it never authorizes a redemption.
 */
export const startGatewayAssertionRedemptionCleanup = Effect.fn('GatewayAssertionRedemptionCleanup.start')(
  function* startGatewayAssertionRedemptionCleanupEffect(
    owner: string,
    clockSkewSeconds: number,
    prune: (expiredBefore: SQL<Date>) => Effect.Effect<void, GatewayAssertionRedemptionUnavailableError>,
  ): Effect.fn.Return<void, never, Scope.Scope> {
    const tick = prune(
      sql<Date>`statement_timestamp() - make_interval(secs => ${clockSkewSeconds}::double precision)`,
    ).pipe(
      Effect.timeoutOption(Duration.seconds(5)),
      Effect.flatMap((result) =>
        Option.isNone(result)
          ? Effect.logWarning('Gateway assertion evidence cleanup timed out', { owner })
          : Effect.void,
      ),
      Effect.catchTag('GatewayAssertionRedemptionUnavailableError', (failure) =>
        Effect.logWarning('Gateway assertion evidence cleanup failed', { owner, reason: failure.reason }),
      ),
      observeRuntimeJob('gateway-assertion-cleanup', owner, 50),
    );
    // Delay the first cleanup too. Layer acquisition and the first request do no pruning.
    yield* forkBackgroundWork(owner)(
      tick.pipe(Effect.repeat(Schedule.spaced(Duration.minutes(1))), Effect.delay(Duration.minutes(1))),
    );
  },
);
