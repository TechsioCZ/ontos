import { PgClient } from '@effect/sql-pg';
import { Cause, Clock, Context, Effect, Exit, Fiber, Layer, Option, Predicate, Redacted, Schema } from 'effect';
import type { Effect as EffectType } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import { ConnectionError, SqlError, UnknownError } from 'effect/sql/SqlError';
import { TestClock } from 'effect/testing';

import { makeGatewayScopeGrantRegistrar } from '../../src/auth/gateway-scope-grant.ts';
import type { GatewayScopeGrantInput } from '../../src/auth/gateway-scope-grant.ts';
import { databaseSecondClock } from '../../src/operations/transaction-time.ts';
import { scriptedPgClientLayer } from '../../src/testing/scripted-pg-client.ts';
import { testSqlConnection } from '../support/sql-connection.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

interface RecordedStatement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

const assertionValue = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJwIn0.c2lnbmF0dXJl';
const grant = (audience: string, legalEntityId?: string): GatewayScopeGrantInput => {
  const tenantScopedGrant: GatewayScopeGrantInput = {
    assertion: Redacted.make(assertionValue),
    audience,
    expiresAtEpochSeconds: 1_800_000_300,
    jti: '50000000-0000-4000-8000-000000000001',
    principalId: '10000000-0000-4000-8000-000000000001',
    tenantId: '20000000-0000-4000-8000-000000000001',
  };
  return legalEntityId === undefined ? tenantScopedGrant : { ...tenantScopedGrant, legalEntityId };
};

/** Registers one grant through a scripted issuer client whose statements `execute` observes. */
const registerWith = (
  input: GatewayScopeGrantInput,
  execute: (sql: string, params: readonly unknown[]) => EffectType.Effect<readonly object[], SqlError> = () =>
    Effect.succeed([]),
) =>
  Effect.gen(function* registerWithScriptedIssuer() {
    const services = yield* Effect.succeed(testSqlConnection(execute)).pipe(
      scriptedPgClientLayer,
      Layer.provide(Reactivity.layer),
      Layer.build,
    );
    const client = Context.get(services, PgClient.PgClient);
    const result = yield* Effect.exit(
      makeGatewayScopeGrantRegistrar(client, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).register(input),
    );
    return { result };
  });

it.effect('scripted PostgreSQL clients retain native SQL identity and single-session pool statistics', () =>
  Effect.gen(function* scriptedClientNativeContract() {
    const services = yield* Effect.succeed(testSqlConnection(() => Effect.succeed([]))).pipe(
      scriptedPgClientLayer,
      Layer.provide(Reactivity.layer),
      Layer.build,
    );
    const client = Context.get(services, PgClient.PgClient);
    const sqlClient = SqlClient.SqlClient.of(client);
    expect(yield* sqlClient.unsafe('select 1')).toEqual([]);
    expect(client.poolStats).toBeDefined();
    expect(yield* client.poolStats).toEqual({ acquiring: 0, idle: 0, max: 1, min: 1, pending: 0, used: 1 });
    const raw = yield* client.queryTextValues('select 1').pipe(Effect.exit);
    expect(Exit.isFailure(raw) && Cause.squash(raw.cause)).toBe(
      'Raw text results are unavailable on a scripted PostgreSQL client',
    );
  }),
);

it.effect('one answer of the database clock serves every issuance until it no longer settles the second', () =>
  Effect.gen(function* databaseSecondIsShared() {
    let asked = 0;
    // The application clock is five minutes ahead and never enters the answer; the database starts 200 ms into a second.
    const applicationAhead = 300_000;
    const databaseStart = 1_800_000_000_200;
    yield* TestClock.setTime(databaseStart + applicationAhead);
    const services = yield* Effect.succeed(
      testSqlConnection(() =>
        Clock.currentTimeMillis.pipe(
          Effect.map((millis) => {
            asked += 1;
            return [{ database_millis: millis - applicationAhead }];
          }),
        ),
      ),
    ).pipe(scriptedPgClientLayer, Layer.provide(Reactivity.layer), Layer.build);
    const registrar = makeGatewayScopeGrantRegistrar(
      Context.get(services, PgClient.PgClient),
      FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
    );
    // The exchanges of one signed-in page.
    for (let exchange = 0; exchange < 20; exchange += 1) {
      expect(yield* registrar.databaseTimeSeconds()).toBe(1_800_000_000);
      yield* TestClock.adjust('30 millis');
    }
    expect(asked).toBe(1);
    // Within a millisecond of the next second the held answer names two, so the database says which.
    yield* TestClock.adjust('199 millis');
    expect(yield* registrar.databaseTimeSeconds()).toBe(1_800_000_000);
    expect(asked).toBe(2);
    yield* TestClock.adjust('1 millis');
    expect(yield* registrar.databaseTimeSeconds()).toBe(1_800_000_001);
    expect(asked).toBe(3);
    // Past a second nothing is reused.
    yield* TestClock.adjust('1 second');
    expect(yield* registrar.databaseTimeSeconds()).toBe(1_800_000_002);
    expect(asked).toBe(4);
  }),
);

it.effect('a slow answer of the database clock is never read as an earlier or a later second', () =>
  Effect.gen(function* slowAnswer() {
    // Stated at .700 and delivered 200 ms later: at any moment the database is up to 200 ms further than it seems.
    let asked = 0;
    const second = databaseSecondClock(
      Effect.sync(() => {
        asked += 1;
        return 1_800_000_000_700;
      }).pipe(Effect.delay('200 millis')),
    );
    const first = yield* Effect.forkChild(second());
    yield* TestClock.adjust('200 millis');
    expect(yield* Fiber.join(first)).toBe(1_800_000_000);
    expect(yield* second()).toBe(1_800_000_000);
    expect(asked).toBe(1);
    yield* TestClock.adjust('99 millis');
    // .799 or .999: still one second. One more millisecond and the bounds part.
    const undecided = yield* Effect.forkChild(second());
    yield* TestClock.adjust('200 millis');
    yield* Fiber.join(undecided);
    expect(asked).toBe(2);
  }),
);

it.effect('audiences without a gateway-grant identity register nothing', () =>
  Effect.gen(function* catalogGrantIsNoOp() {
    const statements: RecordedStatement[] = [];
    const { result } = yield* registerWith(grant('catalog'), (sql, params) => {
      statements.push({ params, sql });
      return Effect.succeed([]);
    });
    expect(Exit.isSuccess(result)).toBe(true);
    expect(statements).toEqual([]);
  }),
);

it.effect('a party-registry grant runs one register call with the exact token and scope', () =>
  Effect.gen(function* partyRegistryGrantRegisters() {
    const statements: RecordedStatement[] = [];
    const legalEntityId = '30000000-0000-4000-8000-000000000001';
    const record = (sql: string, params: readonly unknown[]) => {
      statements.push({ params, sql });
      return Effect.succeed([]);
    };
    expect(Exit.isSuccess((yield* registerWith(grant('party-registry'), record)).result)).toBe(true);
    expect(Exit.isSuccess((yield* registerWith(grant('party-registry', legalEntityId), record)).result)).toBe(true);
    const registerSql =
      'select trust.register_gateway_scope_grant($1, $2, $3::uuid, $4::uuid, $5::uuid, $6::uuid, to_timestamp($7))';
    const fixed = [
      assertionValue,
      'party-registry',
      '50000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000001',
    ];
    expect(statements).toEqual([
      { params: [...fixed, null, 1_800_000_300], sql: registerSql },
      { params: [...fixed, legalEntityId, 1_800_000_300], sql: registerSql },
    ]);
  }),
);

it.effect('database failures surface as an unavailable grant with the cause kept off the wire', () =>
  Effect.gen(function* registrationFailureIsMapped() {
    const cause = new SqlError({ reason: new ConnectionError({ cause: 'issuer outage' }) });
    const { result } = yield* registerWith(grant('party-registry'), () => Effect.fail(cause));
    expect(Exit.isFailure(result)).toBe(true);
    const error = result.pipe(Exit.findErrorOption, Option.getOrUndefined);
    expect(Predicate.isTagged(error, 'GatewayScopeGrantUnavailableError')).toBe(true);
    expect(yield* encodeJson(error)).not.toContain('issuer outage');
    expect(Object.keys(error ?? {})).not.toContain('cause');
  }),
);

it.effect('a database refusal keeps only its SQLSTATE, so the issuer can explain the refusal without its message', () =>
  Effect.gen(function* registrationRefusalIsClassified() {
    const refusal = Object.assign(new Error('gateway audience is not enrolled for scope grants'), { code: '22023' });
    const cause = new SqlError({ reason: new UnknownError({ cause: refusal, operation: 'query' }) });
    const { result } = yield* registerWith(grant('party-registry'), () => Effect.fail(cause));
    const error = result.pipe(Exit.findErrorOption, Option.getOrUndefined);
    expect(error?.sqlState).toBe('22023');
    expect(yield* encodeJson(error)).not.toContain('not enrolled');
    const outage = new SqlError({ reason: new ConnectionError({ cause: 'issuer outage' }) });
    const unanswered = yield* registerWith(grant('party-registry'), () => Effect.fail(outage));
    expect(unanswered.result.pipe(Exit.findErrorOption, Option.getOrUndefined)?.sqlState).toBeUndefined();
  }),
);
