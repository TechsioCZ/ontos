import { GatewayAssertionReplayError } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { Effect, Schema, Stream } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import type { SqlConnection } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { makeGatewayAssertionRedemption } from '../../src/auth/gateway-assertion-redemption-runtime.ts';

const expiresAtEpochSeconds = 1_800_000_000;
const issuedAtEpochSeconds = expiresAtEpochSeconds - 300;
const assertion = {
  audience: 'pricing',
  expiresAtEpochSeconds,
  issuedAtEpochSeconds,
  issuer: 'ontos-shell',
  jti: '11111111-1111-4111-8111-111111111111',
};

/** The real redemption over a database that answers every statement with these rows and counts them. */
const redemptionAnswering = Effect.fn('PricingRedemptionClock.redemptionAnswering')(function* redemptionAnswering(
  rows: readonly { readonly accepted: boolean }[],
) {
  const statements: string[] = [];
  const answer = (statement: string) =>
    Effect.sync(() => {
      statements.push(statement);
      return rows;
    });
  const connection: SqlConnection.Connection = {
    execute: answer,
    executeRaw: answer,
    executeStream: () => Stream.empty,
    executeUnprepared: answer,
    executeValues: () => Effect.succeed([]),
    executeValuesUnprepared: () => Effect.succeed([]),
  };
  const client = yield* SqlClient.make({
    acquirer: Effect.succeed(connection),
    compiler: PgClient.makeCompiler(),
    driver: 'pricing-redemption-unit',
    spanAttributes: [],
  }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));
  return { redemption: makeGatewayAssertionRedemption(client), statements };
});

it.effect.each([
  { name: 'twenty milliseconds behind', processClockMillis: issuedAtEpochSeconds * 1000 - 20 },
  { name: 'five minutes behind', processClockMillis: (issuedAtEpochSeconds - 300) * 1000 },
  { name: 'five minutes past the end', processClockMillis: (expiresAtEpochSeconds + 300) * 1000 },
])('the database alone judges the time of a proof while this process is $name', ({ processClockMillis }) =>
  Effect.gen(function* databaseJudgesTime() {
    yield* TestClock.setTime(processClockMillis);
    const accepting = yield* redemptionAnswering([{ accepted: true }]);
    yield* accepting.redemption.consume(assertion);
    expect(accepting.statements).toHaveLength(1);

    // The database refused it (ended, used before, issued ahead), or it ended while it was being spent.
    const refusing = yield* redemptionAnswering([]);
    const refused = yield* refusing.redemption.consume(assertion).pipe(Effect.flip);
    expect(Schema.is(GatewayAssertionReplayError)(refused)).toBe(true);
    const late = yield* redemptionAnswering([{ accepted: false }]);
    const ended = yield* late.redemption.consume(assertion).pipe(Effect.flip);
    expect(Schema.is(GatewayAssertionReplayError)(ended)).toBe(true);
  }),
);
