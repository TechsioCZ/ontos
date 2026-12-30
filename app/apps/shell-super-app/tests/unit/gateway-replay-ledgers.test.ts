import { GatewayAssertionReplayError } from '@app/core-runtime';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { makeShellGatewayAssertionRedemption } from '../../api/auth/gateway-assertion-redemption.service.ts';
import {
  GatewayDelegationExchangeReplay,
  makeGatewayDelegationExchangeLedger,
} from '../../api/auth/gateway-delegation-exchanges.service.ts';

/*
 * What one claim of single-use evidence costs and how its answer is read. That PostgreSQL itself admits one of two
 * concurrent claims and keeps unexpired evidence is proved by the integration tests of the same two ledgers.
 */

const jti = '60000000-0000-4000-8000-000000000001';
const exchange = {
  exchangeId: '60000000-0000-4000-8000-000000000002',
  expiresAtEpochSeconds: 300,
  requestFingerprint: 'a'.repeat(64),
  sourceJti: jti,
};
const redemption = { audience: 'shell-super-app', expiresAtEpochSeconds: 300, issuer: 'https://shell.test', jti };

/** An executor whose database answers every statement with `rows`, and the statements it was sent. */
const scripted = (rows: readonly object[]) => {
  const statements: string[] = [];
  const connection = testSqlConnection((statement) => {
    statements.push(statement);
    return Effect.succeed(rows);
  });
  return Layer.build(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))).pipe(
    Effect.flatMap((client) => testCoreDatabase.pipe(Effect.provideContext(client))),
    Effect.map((executor) => ({ executor, statements })),
  );
};

it.effect('claims an exchange and removes expired ones in one statement, and refuses a claim without a row', () =>
  Effect.gen(function* exchangeClaim() {
    const free = yield* scripted([{ exchange_id: exchange.exchangeId }]);
    const ledger = makeGatewayDelegationExchangeLedger(free.executor);
    yield* ledger.reserve(exchange);
    expect(free.statements).toHaveLength(1);
    expect(free.statements[0]).toContain('on conflict (source_jti, exchange_id) do nothing');
    // The runtime role may only select, insert and delete here: a row lock would refuse every exchange.
    expect(free.statements[0]).not.toMatch(/for (?:no key )?update/iu);
    const taken = yield* scripted([]);
    const replayed = yield* makeGatewayDelegationExchangeLedger(taken.executor).reserve(exchange).pipe(Effect.flip);
    expect(Schema.is(GatewayDelegationExchangeReplay)(replayed)).toBe(true);
    // An expired exchange is refused before it reaches the database.
    yield* TestClock.adjust('301 seconds');
    const expired = yield* ledger.reserve(exchange).pipe(Effect.flip);
    expect(Schema.is(GatewayDelegationExchangeReplay)(expired)).toBe(true);
    expect(free.statements).toHaveLength(1);
  }),
);

it.effect('redeems an assertion and removes expired evidence in one statement, and refuses a second redemption', () =>
  Effect.gen(function* assertionClaim() {
    const free = yield* scripted([{ jti }]);
    const store = makeShellGatewayAssertionRedemption(free.executor);
    yield* store.consume(redemption);
    expect(free.statements).toHaveLength(1);
    expect(free.statements[0]).toContain('on conflict do nothing');
    // The runtime role may only select, insert and delete here: a row lock would refuse every redemption.
    expect(free.statements[0]).not.toMatch(/for (?:no key )?update/iu);
    const taken = yield* scripted([]);
    const replayed = yield* makeShellGatewayAssertionRedemption(taken.executor).consume(redemption).pipe(Effect.flip);
    expect(Schema.is(GatewayAssertionReplayError)(replayed)).toBe(true);
    yield* TestClock.adjust('10 minutes');
    const expired = yield* store.consume(redemption).pipe(Effect.flip);
    expect(Schema.is(GatewayAssertionReplayError)(expired)).toBe(true);
    expect(free.statements).toHaveLength(1);
  }),
);
