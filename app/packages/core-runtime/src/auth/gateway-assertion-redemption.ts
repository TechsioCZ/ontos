import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { GatewayAssertionRedemptionUnavailableError } from './gateway-assertion-redemption-unavailable-error.ts';
import type { GatewayAssertionReplayError } from './gateway-assertion-replay-error.ts';

export { GatewayAssertionRedemptionUnavailableError } from './gateway-assertion-redemption-unavailable-error.ts';
export { GatewayAssertionReplayError } from './gateway-assertion-replay-error.ts';

export interface GatewayAssertionRedemptionInput {
  readonly audience: string;
  readonly expiresAtEpochSeconds: number;
  /**
   * When the assertion says it was issued: never ahead of the database. An assertion that leaves it out lived
   * `GATEWAY_ASSERTION_TTL_SECONDS` before its end.
   */
  readonly issuedAtEpochSeconds?: number;
  readonly issuer: string;
  readonly jti: string;
}

/** How long an ordinary assertion lives and how far around its life a receiver still accepts it. */
export interface GatewayAssertionTimeRule {
  readonly clockSkewSeconds: number;
  readonly lifetimeSeconds: number;
}

/**
 * Whether the assertion is usable on the clock of the database that runs the statement: issued, and not ended. A ledger
 * states it in the statement that claims the nonce, so no clock of a process takes part in the answer.
 */
export const gatewayAssertionUsableNow = (
  input: Pick<GatewayAssertionRedemptionInput, 'expiresAtEpochSeconds' | 'issuedAtEpochSeconds'>,
  { clockSkewSeconds, lifetimeSeconds }: GatewayAssertionTimeRule,
): SQL<boolean> =>
  sql<boolean>`(clock_timestamp() < to_timestamp(${input.expiresAtEpochSeconds + clockSkewSeconds}::double precision) and to_timestamp(${input.issuedAtEpochSeconds ?? input.expiresAtEpochSeconds - lifetimeSeconds}::double precision) <= clock_timestamp() + make_interval(secs => ${clockSkewSeconds}::double precision))`;

export type GatewayAssertionRedemptionError = GatewayAssertionReplayError | GatewayAssertionRedemptionUnavailableError;

export interface GatewayAssertionRedemption {
  /**
   * Atomically records the first redemption of (issuer, audience, jti); every replay fails closed. The ledger's database
   * alone judges the assertion's time in that same statement: the verifier only authenticated what the assertion says.
   */
  readonly consume: (input: GatewayAssertionRedemptionInput) => Effect.Effect<void, GatewayAssertionRedemptionError>;
}

export class GatewayAssertionRedemptionService extends Context.Service<
  GatewayAssertionRedemptionService,
  GatewayAssertionRedemption
>()('@app/core-runtime/auth/gateway-assertion-redemption/GatewayAssertionRedemptionService') {}
