import { makeEffectDrizzleAuthAdapter } from '@app/better-auth-effect-drizzle/server';
import {
  GatewayAssertionRedemptionService,
  GatewayAssertionRedemptionUnavailableError,
  GatewayAssertionReplayError,
} from '@app/core-runtime';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, Effect, Fiber, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { AuthDatabase } from '../../api/auth/db/client.ts';
import { authDatabaseSchema, authRelations } from '../../api/auth/db/schema.ts';
import {
  ShellGatewayAssertionRedemptionLive,
  makeShellGatewayAssertionRedemption,
} from '../../api/auth/gateway-assertion-redemption.service.ts';
import {
  GatewayDelegationExchangeLedger,
  GatewayDelegationExchangeLedgerLive,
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

/** An executor whose database gives `answer` to every statement, and the statements it was sent. */
const answering = (answer: Effect.Effect<readonly object[]>) => {
  const statements: string[] = [];
  const connection = testSqlConnection((statement) => {
    statements.push(statement);
    return answer;
  });
  return Layer.build(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))).pipe(
    Effect.flatMap((client) => testCoreDatabase.pipe(Effect.provideContext(client))),
    Effect.map((executor) => ({ executor, statements })),
  );
};

const scripted = (rows: readonly object[]) => answering(Effect.succeed(rows));

it.effect('claims an exchange in one statement that cleans nothing, and refuses a claim without a row', () =>
  Effect.gen(function* exchangeClaim() {
    const free = yield* scripted([{ exchange_id: exchange.exchangeId }]);
    const ledger = makeGatewayDelegationExchangeLedger(free.executor);
    yield* ledger.reserve(exchange);
    expect(free.statements).toHaveLength(1);
    expect(free.statements[0]).toContain('on conflict (source_jti, exchange_id) do nothing');
    expect(free.statements[0]).not.toContain('delete');
    const taken = yield* scripted([]);
    const replayed = yield* makeGatewayDelegationExchangeLedger(taken.executor).reserve(exchange).pipe(Effect.flip);
    expect(Schema.is(GatewayDelegationExchangeReplay)(replayed)).toBe(true);
    // The database alone says whether the exchange expired: a process clock ahead of it refuses nothing.
    expect(free.statements[0]).toContain('where clock_timestamp() <');
    yield* TestClock.adjust('301 seconds');
    yield* ledger.reserve(exchange);
  }),
);

it.effect('redeems an assertion in one statement that cleans nothing, and refuses a second redemption', () =>
  Effect.gen(function* assertionClaim() {
    const free = yield* scripted([{ usable: true }]);
    const store = makeShellGatewayAssertionRedemption(free.executor);
    yield* store.consume(redemption);
    expect(free.statements).toHaveLength(1);
    expect(free.statements[0]).toContain('on conflict do nothing');
    expect(free.statements[0]).not.toContain('delete');
    const taken = yield* scripted([]);
    const replayed = yield* makeShellGatewayAssertionRedemption(taken.executor).consume(redemption).pipe(Effect.flip);
    expect(Schema.is(GatewayAssertionReplayError)(replayed)).toBe(true);
    // One the database accepted and then found ended when the claim was stored is not a pass.
    const late = yield* scripted([{ usable: false }]);
    const ended = yield* makeShellGatewayAssertionRedemption(late.executor).consume(redemption).pipe(Effect.flip);
    expect(Schema.is(GatewayAssertionReplayError)(ended)).toBe(true);
    // The database alone judges the time, before and after the claim: a process clock ahead of it refuses nothing.
    expect(free.statements[0]?.match(/clock_timestamp\(\) </gu)).toHaveLength(2);
    yield* TestClock.adjust('10 minutes');
    yield* store.consume(redemption);
  }),
);

it.effect('keeps claims valid and single-use while the background cleanup fails', () =>
  Effect.gen(function* failingCleanup() {
    const claimed = new Set<string>();
    let cleanups = 0;
    const connection = testSqlConnection((statement) => {
      if (statement.includes('delete from')) {
        cleanups += 1;
        // The runtime role may only select, insert and delete here: a row lock would refuse every cleanup.
        expect(statement).not.toMatch(/for (?:no key )?update/iu);
        expect(statement).toContain('pg_try_advisory_xact_lock');
        return Effect.fail(new SqlError({ reason: new UnknownError({ cause: new Error('cleanup refused') }) }));
      }
      const ledger = statement.includes('gateway_relay_exchanges') ? 'exchange' : 'assertion';
      const rows = claimed.has(ledger) ? [] : [{ usable: true }];
      claimed.add(ledger);
      return Effect.succeed(rows);
    });
    const client = yield* Layer.build(
      scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    );
    const executor = yield* makeWithDefaults({ relations: authRelations }).pipe(Effect.provideContext(client));
    const adapter = yield* makeEffectDrizzleAuthAdapter(executor, authDatabaseSchema);
    const services = yield* Layer.build(
      Layer.mergeAll(ShellGatewayAssertionRedemptionLive, GatewayDelegationExchangeLedgerLive).pipe(
        Layer.provide(Layer.succeed(AuthDatabase, { adapter, executor })),
      ),
    );
    const redemptions = Context.get(services, GatewayAssertionRedemptionService);
    const exchanges = Context.get(services, GatewayDelegationExchangeLedger);
    // No request cleans: the first cleanup of each ledger runs a minute after start, and its failure stays there.
    yield* redemptions.consume(redemption);
    expect(cleanups).toBe(0);
    yield* TestClock.adjust('61 seconds');
    expect(cleanups).toBe(2);
    yield* exchanges.reserve(exchange);
    const redeemedAgain = yield* redemptions.consume(redemption).pipe(Effect.flip);
    expect(Schema.is(GatewayAssertionReplayError)(redeemedAgain)).toBe(true);
    const reservedAgain = yield* exchanges.reserve(exchange).pipe(Effect.flip);
    expect(Schema.is(GatewayDelegationExchangeReplay)(reservedAgain)).toBe(true);
    // The next minute tries again.
    yield* TestClock.adjust('60 seconds');
    expect(cleanups).toBe(4);
  }),
);

it.effect('ends a redemption the database never answers as unavailable after its own five seconds', () =>
  Effect.gen(function* silentDatabase() {
    const silent = yield* answering(Effect.never);
    const waiting = yield* makeShellGatewayAssertionRedemption(silent.executor)
      .consume(redemption)
      .pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust('4999 millis');
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust('1 millis');
    expect(Schema.is(GatewayAssertionRedemptionUnavailableError)(yield* Fiber.join(waiting))).toBe(true);
    expect(silent.statements).toHaveLength(1);
  }),
);
