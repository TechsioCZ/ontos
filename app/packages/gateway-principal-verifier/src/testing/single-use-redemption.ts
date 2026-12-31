import { GatewayAssertionReplayError } from '@app/core-runtime/auth/gateway-assertion-redemption';
import type { GatewayAssertionRedemption } from '@app/core-runtime/auth/gateway-assertion-redemption';
import { GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { Clock, Effect } from 'effect';

import { assertionTimeHolds } from '../server.ts';

/**
 * An in-process stand-in for an owner's redemption ledger, for a test without one: each assertion once, and only while
 * it is usable. It judges the time as the real ledgers do in their statement; here the clock of the test is theirs.
 */
export const makeSingleUseRedemption = (): GatewayAssertionRedemption => {
  const redeemed = new Set<string>();
  return {
    consume: ({
      expiresAtEpochSeconds,
      issuedAtEpochSeconds = expiresAtEpochSeconds - GATEWAY_ASSERTION_TTL_SECONDS,
      jti,
    }) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((millis) => {
          if (
            redeemed.has(jti) ||
            !assertionTimeHolds({ expiresAtEpochSeconds, issuedAtEpochSeconds }, millis / 1000)
          ) {
            return Effect.fail(new GatewayAssertionReplayError({ reason: 'The test assertion is not usable now' }));
          }
          redeemed.add(jti);
          return Effect.void;
        }),
      ),
  };
};
