import { mkdtemp, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, Effect, FileSystem, Layer, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import type { SqlClient } from 'effect/sql';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';
import { TestClock } from 'effect/testing';

import { GatewayAssertionRedemptionService } from '../../../packages/core-runtime/src/auth/gateway-assertion-redemption.ts';
import type {
  GatewayAssertionRedemption,
  GatewayAssertionRedemptionInput,
} from '../../../packages/core-runtime/src/auth/gateway-assertion-redemption.ts';
import {
  scriptedPgClientLayer,
  testSqlConnection,
} from '../../../packages/core-runtime/src/testing/scripted-pg-client.ts';
import {
  discoverGatewayAssertionRedemptionLedger,
  planActionBoundaryScaffold,
  renderGatewayAssertionRedemptionFacade,
  renderGatewayAssertionRedemptionRuntime,
} from '../microvertical-action-boundary/scaffold.mts';
import type { GatewayAssertionRedemptionSweep } from '../microvertical-action-boundary/scaffold.mts';
import {
  formatGeneratedMutationContent,
  MODULE_CONTRACT_GENERATOR_HEADER,
  ONTOS_MODULE_CONTRACT_PACKAGE_SCHEMA_VERSION,
} from '../shared.mts';
import type { Mutation } from '../shared.mts';
import { write } from './fixture-files.mts';
import { withCreatedFixture } from './fixture-ownership.mts';

const appRoot = fileURLToPath(new URL('../../../', import.meta.url));
const verticalsRoot = path.join(appRoot, 'verticals');
const ledgerSchema = 'commerce_search';
const ledgerTable = `"${ledgerSchema}"."gateway_assertion_redemptions"`;
const skewSeconds = 30;
const retentionSeconds = skewSeconds + 5;
const sweepBatch = 1000;
const databaseNowEpochSeconds = 1_700_000_000;
const expiresAtEpochSeconds = 1_700_000_300;
const acceptedUntilEpochSeconds = expiresAtEpochSeconds + skewSeconds;
const deadlineMillis = acceptedUntilEpochSeconds * 1000;
const localNowMillis = deadlineMillis - 60_000;
const replayTag = 'GatewayAssertionReplayError';
const unavailableTag = 'GatewayAssertionRedemptionUnavailableError';
const fixtureAppId = 'commerce-search';
const fixtureVertical = { appId: fixtureAppId };
const runtimeRelativePath = path.join('src', 'auth', 'gateway-assertion-redemption-runtime.ts');
const facadeRelativePath = path.join('api', 'auth', 'gateway-assertion-redemption.ts');
const packageManifest = 'package.json';
const redemptionRuntimeModule = '../../src/auth/gateway-assertion-redemption-runtime.ts';
const assertion: GatewayAssertionRedemptionInput = {
  audience: fixtureAppId,
  expiresAtEpochSeconds,
  issuer: 'https://shell.ontos.test',
  jti: '60000000-0000-4000-8000-000000000001',
};

/** The complete redemption statement, whitespace-normalized as the scripted client records it. */
const INSERT_STATEMENT = `INSERT INTO ${ledgerTable} (audience, expires_at, issuer, jti) SELECT $1, to_timestamp($2::double precision), $3, $4::uuid WHERE clock_timestamp() < to_timestamp($5::double precision) ON CONFLICT (issuer, audience, jti) DO NOTHING RETURNING clock_timestamp() < to_timestamp($6::double precision) AS accepted`;
/**
 * The complete direct sweep statement: a bounded oldest-first selection, claimed with FOR UPDATE SKIP LOCKED so two
 * sweepers take disjoint rows, deleted by its full nonce identity.
 */
const SWEEP_STATEMENT = `DELETE FROM ${ledgerTable} AS redemption USING ( SELECT issuer, audience, jti FROM ${ledgerTable} WHERE expires_at < statement_timestamp() - make_interval(secs => $1::double precision) ORDER BY expires_at LIMIT $2::integer FOR UPDATE SKIP LOCKED ) AS expired WHERE redemption.issuer = expired.issuer AND redemption.audience = expired.audience AND redemption.jti = expired.jti RETURNING true AS swept`;
/** The complete routine sweep statement of an owner whose ledger is restricted. */
const ROUTINE_SWEEP_STATEMENT = `SELECT "${ledgerSchema}"."sweep_expired_gateway_assertion_redemptions"($1::double precision, $2::integer) AS swept`;
/** PostgreSQL's answer to a conflict target no unique index arbitrates. */
const MISSING_ARBITER = 'there is no unique or exclusion constraint matching the ON CONFLICT specification';

const normalizeStatement = (sql: string): string => sql.replaceAll(/\s+/gu, ' ').trim();

interface LedgerRow {
  readonly expiresAtEpochSeconds: number;
  readonly key: string;
  /** The physical row address inside its partition; equal addresses in two partitions are two rows. */
  readonly partition: string;
}

interface RecordedStatement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

const AppIdSchema = Schema.String.pipe(Schema.brand('AppId'));
const PackageAppIdSchema = Schema.fromJsonString(Schema.Struct({ modernjs: Schema.Struct({ appId: AppIdSchema }) }));
const PackageDependenciesSchema = Schema.fromJsonString(
  Schema.Struct({ dependencies: Schema.Record(Schema.String, Schema.String) }),
);

const withTemporaryDirectory = withCreatedFixture(
  Effect.promise(() => mkdtemp(path.join(tmpdir(), 'ontos-redemption-generator-'))),
);

/**
 * A PostgreSQL stand-in for one partitioned audience ledger: the (issuer, audience, jti) arbiter when the ledger
 * declares it, the database clock before the insert and after it, and the ordered expiry index the sweep descends.
 * It answers only the complete statements of the generated runtime; any other text dies as unexpected.
 */
const makeLedger = (arbiter = true) => {
  const rows = new Map<string, LedgerRow>();
  const statements: RecordedStatement[] = [];
  const clock = { afterInsertEpochSeconds: databaseNowEpochSeconds, epochSeconds: databaseNowEpochSeconds };
  const delivery = { beforeAnswer: Effect.void };
  const insert = (params: readonly unknown[]) => {
    const [audience, expiresAt, issuer, jti, admittedUntil, confirmedUntil] = params;
    const key = `${String(issuer)}|${String(audience)}|${String(jti)}`;
    if (clock.epochSeconds >= Number(admittedUntil) || rows.has(key)) {
      return [];
    }
    rows.set(key, { expiresAtEpochSeconds: Number(expiresAt), key, partition: String(expiresAt) });
    return [{ accepted: clock.afterInsertEpochSeconds < Number(confirmedUntil) }];
  };
  const sweep = (params: readonly unknown[]) => {
    const [retention, batch] = params;
    const expired = [...rows.values()]
      .filter((row) => row.expiresAtEpochSeconds < clock.epochSeconds - Number(retention))
      .toSorted((left, right) => left.expiresAtEpochSeconds - right.expiresAtEpochSeconds)
      .slice(0, Number(batch));
    for (const row of expired) {
      rows.delete(row.key);
    }
    return expired.map(() => ({ swept: true }));
  };
  const execute = (sql: string, params: readonly unknown[]) => {
    statements.push({ params, sql });
    const statement = normalizeStatement(sql);
    if (statement === INSERT_STATEMENT) {
      return arbiter
        ? Effect.sync(() => insert(params)).pipe(Effect.tap(() => delivery.beforeAnswer))
        : Effect.fail(new SqlError({ reason: new ConnectionError({ cause: MISSING_ARBITER }) }));
    }
    if (statement === SWEEP_STATEMENT) {
      return Effect.succeed(sweep(params));
    }
    return Effect.die(`unexpected statement: ${statement}`);
  };
  const pgClient = scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(
    Layer.provideMerge(Reactivity.layer),
  );
  return { clock, delivery, pgClient, rows, statements };
};

type Ledger = ReturnType<typeof makeLedger>;

const seedRows = (ledger: Ledger, expiries: readonly number[]): void => {
  for (const [index, expiresAt] of expiries.entries()) {
    const key = `issuer|${fixtureAppId}|${index}`;
    ledger.rows.set(key, { expiresAtEpochSeconds: expiresAt, key, partition: String(index % 2) });
  }
};

/** The service the rendered runtime declares for its dedicated redemption connection. */
type RenderedRedemptionDatabase = 'GatewayAssertionRedemptionDatabase';

interface RenderedRuntime {
  readonly GatewayAssertionRedemptionDatabaseLive: Layer.Layer<RenderedRedemptionDatabase, never, PgClient.PgClient>;
  readonly GatewayAssertionRedemptionLive: Layer.Layer<
    GatewayAssertionRedemptionService,
    never,
    RenderedRedemptionDatabase
  >;
  readonly makeGatewayAssertionRedemption: (client: SqlClient.SqlClient) => GatewayAssertionRedemption;
  readonly sweepExpiredGatewayAssertionRedemptions: (client: SqlClient.SqlClient) => Effect.Effect<number, unknown>;
}

const RenderedRuntimeSchema = Schema.Struct({
  GatewayAssertionRedemptionDatabaseLive: Schema.declare<RenderedRuntime['GatewayAssertionRedemptionDatabaseLive']>(
    (value): value is RenderedRuntime['GatewayAssertionRedemptionDatabaseLive'] => Predicate.isObject(value),
  ),
  GatewayAssertionRedemptionLive: Schema.declare<RenderedRuntime['GatewayAssertionRedemptionLive']>(
    (value): value is RenderedRuntime['GatewayAssertionRedemptionLive'] => Predicate.isObject(value),
  ),
  makeGatewayAssertionRedemption: Schema.declare<RenderedRuntime['makeGatewayAssertionRedemption']>(
    (value): value is RenderedRuntime['makeGatewayAssertionRedemption'] => Predicate.isFunction(value),
  ),
  sweepExpiredGatewayAssertionRedemptions: Schema.declare<RenderedRuntime['sweepExpiredGatewayAssertionRedemptions']>(
    (value): value is RenderedRuntime['sweepExpiredGatewayAssertionRedemptions'] => Predicate.isFunction(value),
  ),
});

/** The imports a rendered runtime module needs, from the leaf modules that load without the workspace bundler. */
const RENDERED_RUNTIME_IMPORTS = `import {
  GatewayAssertionRedemptionService,
  GatewayAssertionRedemptionUnavailableError,
  GatewayAssertionReplayError,
} from '@app/core-runtime/auth/gateway-assertion-redemption';
import type {
  GatewayAssertionRedemption,
  GatewayAssertionRedemptionInput,
} from '@app/core-runtime/auth/gateway-assertion-redemption';
import { PgClient } from '@effect/sql-pg';
import { Clock, Context, Duration, Effect, Layer, Schedule, Schema } from 'effect';
import type { SqlClient } from 'effect/sql';

const GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS = ${skewSeconds};
`;

/**
 * The runtime exactly as the generator renders it, written as a module beside the workspace Effect so its
 * redemption, sweep and layers run instead of being read. Only its import block is replaced by the leaf modules
 * and its host pool constructor is left out; every statement and every layer is the rendered text.
 */
const renderedRuntime = (directory: string, sweep: GatewayAssertionRedemptionSweep) =>
  Effect.gen(function* renderRuntime() {
    const source = renderGatewayAssertionRedemptionRuntime(fixtureVertical, ledgerSchema, sweep);
    const importsEnd = "import type { SqlClient } from 'effect/sql';\n";
    const poolStart = source.lastIndexOf('/**', source.indexOf('export const gatewayAssertionRedemptionPgClient'));
    const poolEnd = source.indexOf('export const GatewayAssertionRedemptionDatabaseLive');
    const body = `${source.slice(source.indexOf(importsEnd) + importsEnd.length, poolStart)}${source.slice(poolEnd)}`;
    yield* Effect.promise(() =>
      symlink(path.join(verticalsRoot, fixtureAppId, 'node_modules'), path.join(directory, 'node_modules'), 'dir'),
    );
    yield* write(directory, packageManifest, '{ "type": "module" }\n');
    const runtimeModule = path.join('src', `runtime-${sweep}.ts`);
    yield* write(directory, runtimeModule, `${RENDERED_RUNTIME_IMPORTS}${body}`);
    return yield* Schema.decodeUnknownEffect(RenderedRuntimeSchema)(
      yield* Effect.promise(() => import(pathToFileURL(path.join(directory, runtimeModule)).href)),
    );
  });

/** Runs one scenario against the rendered runtime of the given sweep form. */
const withRenderedRuntime =
  (sweep: GatewayAssertionRedemptionSweep) => (run: (runtime: RenderedRuntime) => Effect.Effect<void, unknown>) =>
    withTemporaryDirectory((directory) => renderedRuntime(directory, sweep).pipe(Effect.flatMap(run)));

const ledgerClient = (ledger: Pick<Ledger, 'pgClient'>) =>
  PgClient.PgClient.pipe(
    Effect.map((client): SqlClient.SqlClient => client),
    Effect.provide(ledger.pgClient),
  );

const consumeWith =
  (runtime: RenderedRuntime) =>
  (ledger: Ledger, input: GatewayAssertionRedemptionInput = assertion) =>
    ledgerClient(ledger).pipe(
      Effect.flatMap((client) => runtime.makeGatewayAssertionRedemption(client).consume(input)),
    );

const sweepOnceWith = (runtime: RenderedRuntime) => (ledger: Ledger) =>
  ledgerClient(ledger).pipe(Effect.flatMap((client) => runtime.sweepExpiredGatewayAssertionRedemptions(client)));

const refusalWith =
  (runtime: RenderedRuntime) =>
  (ledger: Ledger, input: GatewayAssertionRedemptionInput = assertion) =>
    consumeWith(runtime)(ledger, input).pipe(
      Effect.flip,
      Effect.map((error) => error._tag),
    );

const sweepStatements = (ledger: Ledger) =>
  ledger.statements.filter(({ sql }) => normalizeStatement(sql) === SWEEP_STATEMENT);

it.effect(
  'redeems an assertion with exactly one insert-once statement on the nonce arbiter and refuses its replay',
  () =>
    withRenderedRuntime('ledger')((runtime) =>
      Effect.gen(function* redeemOnce() {
        const ledger = makeLedger();
        yield* TestClock.setTime(localNowMillis);

        yield* consumeWith(runtime)(ledger);
        expect(ledger.statements).toHaveLength(1);
        const [redemption] = ledger.statements;
        expect(normalizeStatement(redemption?.sql ?? '')).toBe(INSERT_STATEMENT);
        expect(redemption?.params).toEqual([
          assertion.audience,
          assertion.expiresAtEpochSeconds,
          assertion.issuer,
          assertion.jti,
          acceptedUntilEpochSeconds,
          acceptedUntilEpochSeconds,
        ]);

        expect(yield* refusalWith(runtime)(ledger)).toBe(replayTag);
        expect(ledger.statements).toHaveLength(2);
        expect(ledger.rows.size).toBe(1);
      }),
    ),
);

it.effect('fails closed as unavailable, never accepted, when the ledger has no nonce arbiter', () =>
  withRenderedRuntime('ledger')((runtime) =>
    Effect.gen(function* missingArbiter() {
      const ledger = makeLedger(false);
      yield* TestClock.setTime(localNowMillis);

      expect(yield* refusalWith(runtime)(ledger)).toBe(unavailableTag);
      expect(yield* refusalWith(runtime)(ledger)).toBe(unavailableTag);
      expect(ledger.statements.map(({ sql }) => normalizeStatement(sql))).toEqual([INSERT_STATEMENT, INSERT_STATEMENT]);
      expect(ledger.rows.size).toBe(0);
    }),
  ),
);

it.effect(
  'refuses an assertion past expiry plus skew on the local clock, or for another audience, without a statement',
  () =>
    withRenderedRuntime('ledger')((runtime) =>
      Effect.gen(function* refuseLocally() {
        const expired = makeLedger();
        yield* TestClock.setTime(deadlineMillis);
        expect(yield* refusalWith(runtime)(expired)).toBe(replayTag);
        expect(expired.statements).toHaveLength(0);

        const foreign = makeLedger();
        yield* TestClock.setTime(localNowMillis);
        expect(yield* refusalWith(runtime)(foreign, { ...assertion, audience: 'catalog' })).toBe(replayTag);
        expect(foreign.statements).toHaveLength(0);
      }),
    ),
);

it.effect('lets the database clock decide expiry before the insert and after it', () =>
  withRenderedRuntime('ledger')((runtime) =>
    Effect.gen(function* databaseTimeExpiry() {
      yield* TestClock.setTime(localNowMillis);

      const expiredInDatabase = makeLedger();
      expiredInDatabase.clock.epochSeconds = acceptedUntilEpochSeconds;
      expiredInDatabase.clock.afterInsertEpochSeconds = acceptedUntilEpochSeconds;
      expect(yield* refusalWith(runtime)(expiredInDatabase)).toBe(replayTag);
      expect(expiredInDatabase.statements).toHaveLength(1);
      expect(expiredInDatabase.rows.size).toBe(0);

      const completedLate = makeLedger();
      completedLate.clock.epochSeconds = acceptedUntilEpochSeconds - 1;
      completedLate.clock.afterInsertEpochSeconds = acceptedUntilEpochSeconds;
      expect(yield* refusalWith(runtime)(completedLate)).toBe(replayTag);
      expect(completedLate.statements).toHaveLength(1);
      expect(completedLate.rows.size).toBe(1);
    }),
  ),
);

it.effect('refuses an answer delivered at the local deadline and accepts one a millisecond before it', () =>
  withRenderedRuntime('ledger')((runtime) =>
    Effect.gen(function* deliveredAtDeadline() {
      const late = makeLedger();
      late.delivery.beforeAnswer = TestClock.setTime(deadlineMillis);
      yield* TestClock.setTime(deadlineMillis - 1000);
      expect(yield* refusalWith(runtime)(late)).toBe(replayTag);
      expect(late.rows.size).toBe(1);

      const inTime = makeLedger();
      inTime.delivery.beforeAnswer = TestClock.setTime(deadlineMillis - 1);
      yield* TestClock.setTime(deadlineMillis - 1000);
      yield* consumeWith(runtime)(inTime);
      expect(inTime.statements).toHaveLength(1);
      expect(inTime.rows.size).toBe(1);
    }),
  ),
);

it.effect('maps a ledger answer it cannot decode to redemption unavailability', () =>
  withRenderedRuntime('ledger')((runtime) =>
    Effect.gen(function* unavailableLedger() {
      yield* TestClock.setTime(localNowMillis);
      const ledger = {
        ...makeLedger(),
        pgClient: scriptedPgClientLayer(
          Effect.succeed(testSqlConnection(() => Effect.succeed([{ accepted: 'yes' }]))),
        ).pipe(Layer.provideMerge(Reactivity.layer)),
      };

      expect(yield* refusalWith(runtime)(ledger)).toBe(unavailableTag);
    }),
  ),
);

it.effect('sweeps only nonces past expiry, skew and the in-flight bound, one bounded batch at a time', () =>
  withRenderedRuntime('ledger')((runtime) =>
    Effect.gen(function* boundedSweep() {
      const ledger = makeLedger();
      const retainedExpiries = [databaseNowEpochSeconds - retentionSeconds, databaseNowEpochSeconds - skewSeconds];
      seedRows(ledger, [
        ...Array.from({ length: 1500 }, (_, offset) => databaseNowEpochSeconds - retentionSeconds - 1 - offset),
        ...retainedExpiries,
      ]);
      yield* TestClock.setTime(localNowMillis);
      yield* consumeWith(runtime)(ledger);

      const sweep = sweepOnceWith(runtime);
      const swept = [yield* sweep(ledger), yield* sweep(ledger), yield* sweep(ledger)];

      expect(swept).toEqual([sweepBatch, 500, 0]);
      expect(sweepStatements(ledger).map(({ params }) => params)).toEqual(
        Array.from({ length: 3 }, () => [retentionSeconds, sweepBatch]),
      );
      expect(
        [...ledger.rows.values()].map((row) => row.expiresAtEpochSeconds).toSorted((left, right) => left - right),
      ).toEqual([...retainedExpiries, assertion.expiresAtEpochSeconds]);
      // The live nonce is still recorded after cleanup: its replay is refused.
      expect(yield* refusalWith(runtime)(ledger)).toBe(replayTag);
    }),
  ),
);

it.effect('sweeps in the background of the redemption layer, never on the request path', () =>
  withRenderedRuntime('ledger')((runtime) =>
    Effect.gen(function* backgroundSweep() {
      const ledger = makeLedger();
      yield* TestClock.setTime(localNowMillis);
      yield* Effect.scoped(
        Effect.gen(function* useRedemptionLayer() {
          const context = yield* Layer.build(
            runtime.GatewayAssertionRedemptionLive.pipe(
              Layer.provide(runtime.GatewayAssertionRedemptionDatabaseLive),
              Layer.provide(ledger.pgClient),
            ),
          );
          yield* TestClock.adjust('1 second');
          expect(sweepStatements(ledger)).toHaveLength(1);

          yield* Context.get(context, GatewayAssertionRedemptionService).consume(assertion);
          expect(normalizeStatement(ledger.statements.at(-1)?.sql ?? '')).toBe(INSERT_STATEMENT);
          expect(sweepStatements(ledger)).toHaveLength(1);

          yield* TestClock.adjust('1 minute');
          expect(sweepStatements(ledger)).toHaveLength(2);
        }),
      );
    }),
  ),
);

/** The sweep section of a rendered runtime: everything between the redemption and the background loop. */
const renderedSweepSection = (source: string) => {
  const redemptionEnd = '\n});\n\n';
  const start =
    source.indexOf(redemptionEnd, source.indexOf('export const makeGatewayAssertionRedemption')) + redemptionEnd.length;
  const end = source.indexOf('const sweepContinuously');
  return { after: source.slice(end), before: source.slice(0, start), section: source.slice(start, end) };
};

/** The single statement of a rendered sweep, with each interpolated constant as the placeholder the client sends. */
const renderedSweepStatement = (section: string) => {
  const template = /client`(?<template>[^`]*)`/u.exec(section)?.groups?.['template'] ?? '';
  const interpolation = /\$\{(?<name>[A-Z_]+)\}/gu;
  const names = Array.from(template.matchAll(interpolation), (match) => match.groups?.['name'] ?? '');
  const sql = template
    .split(interpolation)
    .filter((_, index) => index % 2 === 0)
    .map((part, index) => (index === 0 ? part : `$${index}${part}`))
    .join('');
  return { names, sql: normalizeStatement(sql) };
};

it.effect('renders both sweeps with the same redemption; the direct one deletes by the full nonce identity', () =>
  Effect.sync(() => {
    const ledgerForm = renderGatewayAssertionRedemptionRuntime(fixtureVertical, ledgerSchema, 'ledger');
    const routineForm = renderGatewayAssertionRedemptionRuntime(fixtureVertical, ledgerSchema, 'routine');
    const direct = renderedSweepSection(ledgerForm);
    const routine = renderedSweepSection(routineForm);

    expect(routineForm).not.toContain('DELETE');
    expect(ledgerForm).not.toContain('ctid');
    expect(routine.before).toBe(direct.before);
    expect(routine.after).toBe(direct.after);
    expect(routine.before).toContain('ON CONFLICT (issuer, audience, jti) DO NOTHING');
    expect(routine.section).toContain('Schema.Struct({ swept: Schema.Int })');
    expect(routine.section).toContain("onExcessProperty: 'error'");

    const statement = renderedSweepStatement(routine.section);
    expect(statement.sql).toBe(ROUTINE_SWEEP_STATEMENT);
    const constants = new Map([
      ['RETENTION_SECONDS', retentionSeconds],
      ['SWEEP_BATCH', sweepBatch],
    ]);
    expect(statement.names.map((name) => constants.get(name))).toEqual([retentionSeconds, sweepBatch]);
    expect(routineForm).toContain(`const SWEEP_BATCH = ${sweepBatch};`);
    expect(renderedSweepStatement(direct.section).sql).toBe(SWEEP_STATEMENT);
  }),
);

/** A restricted ledger whose sweep routine answers with the given rows. */
const routineLedger = (rows: readonly object[]) => {
  const statements: RecordedStatement[] = [];
  const execute = (sql: string, params: readonly unknown[]) => {
    statements.push({ params, sql });
    return Effect.succeed(rows);
  };
  const pgClient = scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(
    Layer.provideMerge(Reactivity.layer),
  );
  return { pgClient, statements };
};

it.live('the rendered routine sweep returns the count its routine reports and fails on any other answer', () =>
  withRenderedRuntime('routine')((runtime) =>
    Effect.gen(function* routineSweepAnswer() {
      const sweepWith = (ledger: ReturnType<typeof routineLedger>) =>
        ledgerClient(ledger).pipe(Effect.flatMap((client) => runtime.sweepExpiredGatewayAssertionRedemptions(client)));

      const fullBatch = routineLedger([{ swept: sweepBatch }]);
      expect(yield* sweepWith(fullBatch)).toBe(sweepBatch);
      expect(fullBatch.statements.map(({ params, sql }) => [normalizeStatement(sql), params])).toEqual([
        [ROUTINE_SWEEP_STATEMENT, [retentionSeconds, sweepBatch]],
      ]);
      expect(yield* sweepWith(routineLedger([{ swept: 7 }]))).toBe(7);

      const malformed = [
        [],
        [{ swept: 'all' }],
        [{ swept: 1.5 }],
        [{ swept: 1 }, { swept: 2 }],
        [{ rows: 1, swept: 1 }],
      ];
      const failures = yield* Effect.all(
        malformed.map((rows) =>
          Effect.flip(sweepWith(routineLedger(rows))).pipe(Effect.map(Predicate.isTagged('SchemaError'))),
        ),
      );
      expect(failures).toEqual(malformed.map(() => true));
    }),
  ),
);

const ledgerMigrationFile = 'drizzle/0000_ledger/migration.sql';
const grantMigrationFile = 'drizzle/0001_grants/migration.sql';
const sweepMigrationFile = 'drizzle/0002_sweep/migration.sql';
const laterMigrationFile = 'drizzle/0003_later/migration.sql';
const ownerSchema = 'fixture_owner';
const identityConstraint = 'CONSTRAINT "ledger_identity_uk" UNIQUE("issuer","audience","jti")';
/** A direct sweep needs DELETE, SELECT on what it reads and the UPDATE its FOR UPDATE SKIP LOCKED claim requires. */
const fullGrant = 'SELECT, INSERT, UPDATE (expires_at), DELETE';
const noCleanupMessage = 'has no authorized cleanup';
const unexecutableMessage = 'cannot execute it';
const unenforcedMessage = 'does not enforce its nonce identity';
const unsupportedHistoryMessage = 'unsupported migration history';
const ownerAudience = 'fixture-owner';
const sharedRuntime = 'ontos_runtime';
const sweepRoutine = (schema: string) => `"${schema}"."sweep_expired_gateway_assertion_redemptions"`;
const sweepSignature = (schema: string) => `${sweepRoutine(schema)}(double precision, integer)`;

/** A schema with USAGE for the redeeming login, as an owner migration creates and grants it. */
const schemaMigration = (schema: string, role = sharedRuntime) =>
  `CREATE SCHEMA "${schema}";\n--> statement-breakpoint\nGRANT USAGE ON SCHEMA "${schema}" TO ${role};\n--> statement-breakpoint\n`;

/** A complete ledger in its schema: the inserted columns, NOT NULL, and the nonce identity named by `identity`. */
const ledgerMigration = (
  schema: string,
  identity = 'CONSTRAINT "ledger_identity_uk" UNIQUE("issuer","audience","jti")',
) =>
  `${schemaMigration(schema)}CREATE TABLE "${schema}"."gateway_assertion_redemptions" (
\t"audience" text NOT NULL,
\t"expires_at" timestamp with time zone NOT NULL,
\t"issuer" text NOT NULL,
\t"jti" uuid NOT NULL,
\t"redeemed_at" timestamp with time zone DEFAULT now() NOT NULL${identity === '' ? '' : `,\n\t${identity}`}
);
`;
const tableGrant = (schema: string, privileges: string, role = sharedRuntime) =>
  `GRANT ${privileges} ON TABLE "${schema}"."gateway_assertion_redemptions" TO ${role};\n`;
/** The vetted routine, with EXECUTE only for `executor`. */
const routineMigration = (
  schema: string,
  options: {
    readonly arguments?: string;
    readonly executor?: string;
    readonly returns?: string;
    readonly security?: string;
  } = {},
) => `CREATE OR REPLACE FUNCTION ${sweepRoutine(schema)}(retention_seconds ${options.arguments ?? 'double precision, batch_size integer'}) RETURNS ${options.returns ?? 'integer'} LANGUAGE sql ${options.security ?? 'SECURITY DEFINER'} SET search_path = pg_catalog, pg_temp AS $$ SELECT 0 $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION ${sweepRoutine(schema)}(${options.arguments === undefined ? 'double precision, integer' : `double precision, ${options.arguments.split(', ').at(-1)?.split(' ').at(-1) ?? 'integer'}`}) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ${sweepSignature(schema)} TO ${options.executor ?? sharedRuntime};
`;

const discovered = (directory: string, audience = ownerAudience) =>
  discoverGatewayAssertionRedemptionLedger(directory, audience).pipe(Effect.provide(NodeServices.layer));

const discoveredMode = (directory: string, audience = ownerAudience) =>
  discovered(directory, audience).pipe(Effect.map(Option.map(({ sweep }) => sweep)));

const refusalOf = (directory: string, audience = ownerAudience) =>
  Effect.flip(discovered(directory, audience)).pipe(Effect.map(({ message }) => message));

/** Writes the migration files of one scenario in a fresh vertical directory and answers what discovery decides. */
const writeFiles = (directory: string, files: Readonly<Record<string, string>>) =>
  Effect.forEach(Object.entries(files), ([file, sql]) => write(directory, file, sql), { discard: true });

const scenario = <Answer,>(
  files: Readonly<Record<string, string>>,
  decide: (directory: string) => Effect.Effect<Answer, unknown>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(path.join(tmpdir(), 'ontos-redemption-history-'))),
    (directory) => writeFiles(directory, files).pipe(Effect.andThen(decide(directory))),
    (directory) => Effect.promise(() => rm(directory, { force: true, recursive: true })),
  );

const modeOf = (files: Readonly<Record<string, string>>, audience = ownerAudience) =>
  scenario(files, (directory) => discoveredMode(directory, audience));

const refusedWith = (files: Readonly<Record<string, string>>, audience = ownerAudience) =>
  scenario(files, (directory) => refusalOf(directory, audience));

const directGrant = { [grantMigrationFile]: tableGrant(ownerSchema, fullGrant) };
const redeemOnlyGrant = { [grantMigrationFile]: tableGrant(ownerSchema, 'SELECT, INSERT') };
const ownerLedger = { [ledgerMigrationFile]: ledgerMigration(ownerSchema) };
const vettedRoutine = { [sweepMigrationFile]: routineMigration(ownerSchema) };

it.live('selects the cleanup the redeeming login is authorized to run, and refuses when none is', () =>
  Effect.gen(function* authorizedCleanup() {
    expect(yield* modeOf({ ...ownerLedger, ...directGrant })).toEqual(Option.some('ledger'));
    expect(yield* modeOf({ ...ownerLedger, ...redeemOnlyGrant, ...vettedRoutine })).toEqual(Option.some('routine'));
    // A routine the login may execute wins over a direct grant; the direct DELETE is never a fallback.
    expect(yield* modeOf({ ...ownerLedger, ...directGrant, ...vettedRoutine })).toEqual(Option.some('routine'));

    const noCleanup = yield* refusedWith({ ...ownerLedger, ...redeemOnlyGrant });
    expect(noCleanup).toContain(noCleanupMessage);
    // DELETE and SELECT alone cannot claim a batch FOR UPDATE SKIP LOCKED: the direct sweep is not authorized.
    expect(
      yield* refusedWith({ ...ownerLedger, [grantMigrationFile]: tableGrant(ownerSchema, 'SELECT, INSERT, DELETE') }),
    ).toContain(noCleanupMessage);
    // A SECURITY DEFINER routine left at PostgreSQL's default PUBLIC EXECUTE is callable by every login: refused.
    const publicRoutine = yield* refusedWith({
      ...ownerLedger,
      ...redeemOnlyGrant,
      [sweepMigrationFile]: routineMigration(ownerSchema).replace(/REVOKE ALL ON FUNCTION [^;]*;/u, 'SELECT 1;'),
    });
    expect(publicRoutine).toContain('executable by PUBLIC');
    expect(noCleanup).toContain(
      `${ownerSchema}.sweep_expired_gateway_assertion_redemptions(double precision, integer)`,
    );

    const routineForAnother = yield* refusedWith({
      ...ownerLedger,
      ...redeemOnlyGrant,
      [sweepMigrationFile]: routineMigration(ownerSchema, { executor: 'another_runtime' }),
    });
    expect(routineForAnother).toContain(unexecutableMessage);

    // Cart's committed grants: INSERT and SELECT (jti) cannot name the (issuer, audience, jti) arbiter.
    const narrowSelect = yield* refusedWith({
      ...ownerLedger,
      [grantMigrationFile]: `${tableGrant(ownerSchema, 'INSERT')}${tableGrant(ownerSchema, 'SELECT (jti)')}`,
    });
    expect(narrowSelect).toContain('cannot redeem');
    expect(
      yield* modeOf({
        ...ownerLedger,
        ...vettedRoutine,
        [grantMigrationFile]: `${tableGrant(ownerSchema, 'INSERT')}${tableGrant(ownerSchema, 'SELECT (issuer, audience, jti)')}`,
      }),
    ).toEqual(Option.some('routine'));
  }),
);

it.live("reads effective grants through the role manifest of the audience's actual login", () =>
  Effect.gen(function* manifestAuthority() {
    // Party Registry redeems as party_registry_runtime; the manifest manages contacts, so a migrated DELETE is
    // revoked at bootstrap and only the manifest's SELECT, INSERT remain.
    const party = yield* refusedWith(
      {
        [grantMigrationFile]: tableGrant('contacts', fullGrant, 'party_registry_runtime'),
        [ledgerMigrationFile]: ledgerMigration('contacts'),
      },
      'party-registry',
    );
    expect(party).toContain('party_registry_runtime has no authorized cleanup');
    // The manifest grants a routine only by its exact signature; the migrated EXECUTE alone is revoked at bootstrap.
    expect(
      yield* refusedWith(
        {
          [ledgerMigrationFile]: ledgerMigration('contacts'),
          [sweepMigrationFile]: routineMigration('contacts', { executor: 'party_registry_runtime' }),
        },
        'party-registry',
      ),
    ).toContain(unexecutableMessage);
    // Assortment's manifest grants its login SELECT, INSERT, DELETE and no UPDATE: no direct claim, no cleanup.
    expect(yield* refusedWith({ [ledgerMigrationFile]: ledgerMigration('assortment') }, 'assortment')).toContain(
      'assortment_runtime has no authorized cleanup',
    );
    // A shared-runtime table exception pins Symmy to SELECT, INSERT whatever its migrations grant.
    expect(
      yield* refusedWith(
        {
          [grantMigrationFile]: tableGrant('symmy_integration', fullGrant),
          [ledgerMigrationFile]: ledgerMigration('symmy_integration'),
        },
        'symmy-integration',
      ),
    ).toContain('ontos_runtime has no authorized cleanup');
    expect(
      yield* modeOf(
        {
          [ledgerMigrationFile]: ledgerMigration('symmy_integration'),
          [sweepMigrationFile]: routineMigration('symmy_integration'),
        },
        'symmy-integration',
      ),
    ).toEqual(Option.some('routine'));
  }),
);

it.live('requires the ledger to enforce the (issuer, audience, jti) nonce identity on NOT NULL columns', () =>
  Effect.gen(function* nonceArbiter() {
    const withIdentity = (identity: string, extra = '') =>
      ({ [ledgerMigrationFile]: `${ledgerMigration(ownerSchema, identity)}${extra}`, ...directGrant }) as const;
    const missing = yield* refusedWith(withIdentity(''));
    expect(missing).toContain(unenforcedMessage);
    expect(yield* refusedWith(withIdentity('CONSTRAINT "partial" UNIQUE("issuer","jti")'))).toContain(
      unenforcedMessage,
    );
    expect(
      yield* refusedWith(
        withIdentity('CONSTRAINT "deferred" UNIQUE("issuer","audience","jti") DEFERRABLE INITIALLY DEFERRED'),
      ),
    ).toContain(unenforcedMessage);
    expect(yield* modeOf(withIdentity('CONSTRAINT "ledger_pkey" PRIMARY KEY("issuer","audience","jti")'))).toEqual(
      Option.some('ledger'),
    );
    expect(
      yield* modeOf(
        withIdentity(
          '',
          `CREATE UNIQUE INDEX "ledger_identity_idx" ON "${ownerSchema}"."gateway_assertion_redemptions" ("jti", "issuer", "audience");\n`,
        ),
      ),
    ).toEqual(Option.some('ledger'));
    // A later migration that drops the arbiter or a NOT NULL takes the guarantee away at the head.
    expect(
      yield* refusedWith({
        ...withIdentity(identityConstraint),
        [laterMigrationFile]: `ALTER TABLE "${ownerSchema}"."gateway_assertion_redemptions" DROP CONSTRAINT "ledger_identity_uk";\n`,
      }),
    ).toContain(unenforcedMessage);
    expect(
      yield* refusedWith({
        ...withIdentity(identityConstraint),
        [laterMigrationFile]: `ALTER TABLE "${ownerSchema}"."gateway_assertion_redemptions" ALTER COLUMN "jti" DROP NOT NULL;\n`,
      }),
    ).toContain(unenforcedMessage);
    expect(
      yield* refusedWith({
        [ledgerMigrationFile]: `CREATE TABLE "${ownerSchema}"."gateway_assertion_redemptions" ("audience" text NOT NULL);\n`,
      }),
    ).toContain('lacks the columns');
    // A unique index created IF NOT EXISTS is skipped when a non-unique index already owns its name: the arbiter it
    // declares cannot be proved, so the history is refused rather than certified.
    const namesake = `CREATE INDEX "ledger_identity_idx" ON "${ownerSchema}"."gateway_assertion_redemptions" ("jti");\n--> statement-breakpoint\n`;
    const uniqueIfAbsent = `CREATE UNIQUE INDEX IF NOT EXISTS "ledger_identity_idx" ON "${ownerSchema}"."gateway_assertion_redemptions" ("issuer", "audience", "jti");\n`;
    expect(yield* refusedWith(withIdentity('', `${namesake}${uniqueIfAbsent}`))).toContain(unenforcedMessage);
    expect(yield* refusedWith(withIdentity('', uniqueIfAbsent))).toContain('IF NOT EXISTS');
  }),
);

it.live('resolves the ledger and the sweep routine at the migration head, not from historical CREATE statements', () =>
  Effect.gen(function* migrationHead() {
    const dropTable = `DROP TABLE "${ownerSchema}"."gateway_assertion_redemptions";\n`;
    // A dropped ledger is absent: the owner keeps the fail-closed seam.
    expect(yield* modeOf({ ...ownerLedger, ...directGrant, [laterMigrationFile]: dropTable })).toEqual(Option.none());
    // Renamed away, it is no ledger; renamed in from another table, its declaration is unknown.
    expect(
      yield* modeOf({
        ...ownerLedger,
        ...directGrant,
        [laterMigrationFile]: `ALTER TABLE "${ownerSchema}"."gateway_assertion_redemptions" RENAME TO "retired_redemptions";\n`,
      }),
    ).toEqual(Option.none());
    expect(
      yield* refusedWith({
        [ledgerMigrationFile]: `CREATE TABLE "${ownerSchema}"."receipts" ("jti" uuid NOT NULL);\nALTER TABLE "${ownerSchema}"."receipts" RENAME TO "gateway_assertion_redemptions";\n`,
      }),
    ).toContain(unsupportedHistoryMessage);
    // A schema move carries the ledger and its grants into the new schema, but not USAGE on that schema: PostgreSQL
    // rejects the insert and the sweep there before any table grant applies, so the move needs its own USAGE grant.
    const moveTable = `ALTER TABLE "${ownerSchema}"."gateway_assertion_redemptions" SET SCHEMA "fixture_moved";\n`;
    expect(
      yield* refusedWith({
        ...ownerLedger,
        ...directGrant,
        [laterMigrationFile]: `CREATE SCHEMA "fixture_moved";\n${moveTable}`,
      }),
    ).toContain('cannot use schema fixture_moved');
    const moved = yield* scenario(
      {
        ...ownerLedger,
        ...directGrant,
        [laterMigrationFile]: `${schemaMigration('fixture_moved')}${moveTable}`,
      },
      (directory) => discovered(directory),
    );
    expect(moved).toEqual(Option.some({ schema: 'fixture_moved', sweep: 'ledger' }));
    // A revoked schema USAGE takes the ledger away from the login whatever its table grants.
    expect(
      yield* refusedWith({
        ...ownerLedger,
        ...directGrant,
        [laterMigrationFile]: `REVOKE USAGE ON SCHEMA "${ownerSchema}" FROM ${sharedRuntime};\n`,
      }),
    ).toContain(`cannot use schema ${ownerSchema}`);
    // A dropped routine is no routine; the direct grant then decides.
    expect(
      yield* modeOf({
        ...ownerLedger,
        ...directGrant,
        ...vettedRoutine,
        [laterMigrationFile]: `DROP FUNCTION ${sweepSignature(ownerSchema)};\n`,
      }),
    ).toEqual(Option.some('ledger'));
    expect(
      yield* refusedWith({
        ...ownerLedger,
        ...redeemOnlyGrant,
        ...vettedRoutine,
        [laterMigrationFile]: `ALTER FUNCTION ${sweepSignature(ownerSchema)} RENAME TO "retired_sweep";\n`,
      }),
    ).toContain(noCleanupMessage);
    // A revoked EXECUTE is no authority.
    expect(
      yield* refusedWith({
        ...ownerLedger,
        ...redeemOnlyGrant,
        ...vettedRoutine,
        [laterMigrationFile]: `REVOKE EXECUTE ON FUNCTION ${sweepSignature(ownerSchema)} FROM ${sharedRuntime};\n`,
      }),
    ).toContain(unexecutableMessage);
    // A wrong overload is not the vetted routine; a wrong return type or an invoker routine is refused.
    expect(
      yield* refusedWith({
        ...ownerLedger,
        ...redeemOnlyGrant,
        [sweepMigrationFile]: `CREATE FUNCTION ${sweepRoutine(ownerSchema)}(batch_size integer) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $$ SELECT 0 $$;\n`,
      }),
    ).toContain(noCleanupMessage);
    expect(
      yield* refusedWith({
        ...ownerLedger,
        ...redeemOnlyGrant,
        [sweepMigrationFile]: routineMigration(ownerSchema, { returns: 'bigint' }),
      }),
    ).toContain('returns int8, not integer');
    expect(
      yield* refusedWith({
        ...ownerLedger,
        ...redeemOnlyGrant,
        [sweepMigrationFile]: routineMigration(ownerSchema, { security: 'SECURITY INVOKER' }),
      }),
    ).toContain('is not SECURITY DEFINER');
    // An unqualified reference to the ledger cannot be attributed to a schema.
    expect(
      yield* refusedWith({
        ...ownerLedger,
        ...directGrant,
        [laterMigrationFile]: 'DROP TABLE gateway_assertion_redemptions;\n',
      }),
    ).toContain(unsupportedHistoryMessage);
  }),
);

it.live('reads only the top-level statements PostgreSQL parses from each runner fragment', () =>
  Effect.gen(function* parsedDeclarations() {
    const routineText = routineMigration(ownerSchema).split('\n')[0] ?? '';
    // Text inside comments, strings and routine bodies is never a declaration.
    expect(
      yield* modeOf({
        ...ownerLedger,
        ...directGrant,
        [sweepMigrationFile]: [
          `-- ${routineText}\n`,
          `/* retired: /* nested */ ${routineText} */\n`,
          `COMMENT ON TABLE "${ownerSchema}"."gateway_assertion_redemptions" IS 'see ${routineText.replaceAll("'", "''")}';\n`,
          `DO $body$ BEGIN EXECUTE 'SELECT 1'; END $body$;\n`,
        ].join(''),
      }),
    ).toEqual(Option.some('ledger'));
    expect(yield* refusedWith({ ...ownerLedger, [sweepMigrationFile]: `/* unterminated ${routineText}` })).toContain(
      'failed to parse',
    );
    expect(
      yield* modeOf({
        [ledgerMigrationFile]: `/* ${ledgerMigration('retired').replaceAll('--> statement-breakpoint\n', '')} */\n`,
      }),
    ).toEqual(Option.none());
    expect(
      yield* refusedWith({ ...ownerLedger, ...redeemOnlyGrant, [sweepMigrationFile]: routineMigration('public') }),
    ).toContain('declared in schema public');
    expect(
      yield* refusedWith({ ...ownerLedger, 'drizzle/0001_ledger/migration.sql': ledgerMigration('other_owner') }),
    ).toContain('more than one ledger');
    expect(yield* refusedWith({ [sweepMigrationFile]: routineMigration(ownerSchema) })).toContain('no schema');
    // Named migration roots are replayed too.
    expect(
      yield* modeOf({
        'drizzle-contacts/0000_ledger/migration.sql': ledgerMigration(ownerSchema),
        'drizzle-contacts/0001_grants/migration.sql': tableGrant(ownerSchema, fullGrant),
      }),
    ).toEqual(Option.some('ledger'));
  }),
);

const fixtureVerticalDirectory = path.join('verticals', fixtureAppId);
const moduleOwner = `${MODULE_CONTRACT_GENERATOR_HEADER}
// @ontos-deployment-app-id ${fixtureAppId}
// @ontos-module-id commerce.search
export {};
`;

const writeBoundaryWorkspace = (root: string) =>
  Effect.gen(function* writeBoundaryWorkspaceEffect() {
    yield* write(
      root,
      path.join(fixtureVerticalDirectory, packageManifest),
      `{
  "dependencies": {},
  "modernjs": {
    "appId": "${fixtureAppId}",
    "ontosModule": {
      "contractPath": "/.well-known/ontos-module-manifest.json",
      "manifest": "./vertical.manifest.ts",
      "moduleId": "commerce.search",
      "registration": "./vertical.registration.ts",
      "schemaVersion": ${ONTOS_MODULE_CONTRACT_PACKAGE_SCHEMA_VERSION}
    },
    "role": "api-only",
    "topology": "../../topology/reference-topology.json"
  },
  "name": "@app/${fixtureAppId}",
  "private": true,
  "type": "module",
  "version": "0.1.0"
}
`,
    );
    yield* write(
      root,
      path.join('topology', 'reference-topology.json'),
      `{
  "verticals": [
    {
      "id": "${fixtureAppId}",
      "kind": "vertical",
      "package": "@app/${fixtureAppId}",
      "path": "verticals/${fixtureAppId}",
      "renderer": "none",
      "surfaceProfile": "api-only"
    }
  ]
}
`,
    );
    yield* write(root, path.join(fixtureVerticalDirectory, 'vertical.manifest.ts'), moduleOwner);
    yield* write(root, path.join(fixtureVerticalDirectory, 'vertical.registration.ts'), moduleOwner);
  });

const withBoundaryWorkspace = (run: (root: string) => Effect.Effect<void, unknown>) =>
  withTemporaryDirectory((root) => writeBoundaryWorkspace(root).pipe(Effect.andThen(run(root))));

const planBoundary = (root: string) =>
  planActionBoundaryScaffold(root, { vertical: fixtureAppId }).pipe(
    Effect.map(({ mutations }) => mutations),
    Effect.provide(NodeServices.layer),
  );

const applyMutations = (mutations: readonly Mutation[]) =>
  Effect.forEach(
    mutations,
    (mutation) =>
      mutation.kind === 'delete'
        ? Effect.promise(() => rm(mutation.path))
        : write(path.dirname(mutation.path), path.basename(mutation.path), mutation.content),
    { discard: true },
  );

/**
 * The fixture owner's ledger. Commerce Search's role manifest pins its runtime to SELECT, INSERT, DELETE on the ledger,
 * which cannot claim a direct batch, so the owner sweeps through its vetted routine.
 */
const writeLedgerMigration = (root: string) =>
  write(
    root,
    path.join(fixtureVerticalDirectory, 'drizzle', '0000_redemption', 'migration.sql'),
    `${ledgerMigration(ledgerSchema)}--> statement-breakpoint\n${tableGrant(ledgerSchema, fullGrant)}--> statement-breakpoint\n${routineMigration(ledgerSchema)}`,
  );

/** A later owner migration that drops the ledger and its sweep routine. */
const writeLedgerDrop = (root: string) =>
  write(
    root,
    path.join(fixtureVerticalDirectory, 'drizzle', '0001_drop_redemption', 'migration.sql'),
    `DROP TABLE "${ledgerSchema}"."gateway_assertion_redemptions";\n--> statement-breakpoint\nDROP FUNCTION ${sweepSignature(ledgerSchema)};\n`,
  );

const facadeOwner = `// @generated by OntOS Codesmith MicroVertical Action Boundary v1
// @ontos-action-boundary-owner ${fixtureAppId}`;
/** The complete facade, written out independently of the renderer: the three runtime names from the runtime module. */
const completeFacade = `${facadeOwner}
export {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from '${redemptionRuntimeModule}';
`;

const plannedFiles = (root: string, mutations: readonly Mutation[]) =>
  mutations.map(
    (mutation) => `${mutation.kind}:${path.relative(path.join(root, fixtureVerticalDirectory), mutation.path)}`,
  );

const expectedFacade = (root: string) =>
  formatGeneratedMutationContent(path.join(root, fixtureVerticalDirectory, facadeRelativePath), completeFacade);

it.effect('renders the facade as exactly the three runtime names from the runtime module', () =>
  Effect.sync(() => {
    expect(renderGatewayAssertionRedemptionFacade(fixtureVertical)).toBe(completeFacade);
  }),
);

const contentOf = (mutations: readonly Mutation[], relativePath: string) =>
  mutations.flatMap((mutation) =>
    mutation.kind !== 'delete' && mutation.path.endsWith(relativePath) ? [mutation.content] : [],
  )[0];

it.live('switches the fail-closed seam to the generated runtime facade once the ledger exists', () =>
  withBoundaryWorkspace((root) =>
    Effect.gen(function* facadeLifecycle() {
      const seam = yield* planBoundary(root);
      expect(plannedFiles(root, seam)).not.toContain(`create:${runtimeRelativePath}`);
      expect(contentOf(seam, facadeRelativePath)).toContain('GatewayAssertionRedemptionUnavailableError');
      expect(contentOf(seam, packageManifest)).not.toContain('@effect/sql-pg');
      yield* applyMutations(seam);

      yield* writeLedgerMigration(root);
      const runtime = yield* planBoundary(root);
      expect(plannedFiles(root, runtime)).toEqual([
        `update:${facadeRelativePath}`,
        `create:${runtimeRelativePath}`,
        `update:${packageManifest}`,
      ]);
      expect(contentOf(runtime, facadeRelativePath)).toBe(yield* expectedFacade(root));
      expect(contentOf(runtime, runtimeRelativePath)).toBe(
        yield* formatGeneratedMutationContent(
          path.join(root, fixtureVerticalDirectory, runtimeRelativePath),
          renderGatewayAssertionRedemptionRuntime(fixtureVertical, ledgerSchema, 'routine'),
        ),
      );
      const { dependencies } = yield* Schema.decodeUnknownEffect(PackageDependenciesSchema)(
        contentOf(runtime, packageManifest),
      );
      expect(dependencies['@effect/sql-pg']).toBe('4.1.4');
      yield* applyMutations(runtime);

      expect(yield* planBoundary(root)).toEqual([]);

      // A forward drop of the ledger returns the facade to the fail-closed seam and retires the generated runtime.
      yield* writeLedgerDrop(root);
      const dropped = yield* planBoundary(root);
      expect(plannedFiles(root, dropped)).toEqual([`update:${facadeRelativePath}`, `delete:${runtimeRelativePath}`]);
      expect(contentOf(dropped, facadeRelativePath)).toBe(contentOf(seam, facadeRelativePath));
      yield* applyMutations(dropped);
      const runtimeGone = yield* Effect.promise(() =>
        stat(path.join(root, fixtureVerticalDirectory, runtimeRelativePath))
          .then(() => false)
          .catch(() => true),
      );
      expect(runtimeGone).toBe(true);
      expect(yield* planBoundary(root)).toEqual([]);
    }),
  ),
);

it.live('updates a generated one-name runtime re-export to the complete facade', () =>
  withBoundaryWorkspace((root) =>
    Effect.gen(function* oneNameFacade() {
      yield* writeLedgerMigration(root);
      const facade = yield* expectedFacade(root);
      const spellings = [
        `export { GatewayAssertionRedemptionLive } from '${redemptionRuntimeModule}';`,
        `\nexport { GatewayAssertionRedemptionLive } from '${redemptionRuntimeModule}';`,
        `export {\n  GatewayAssertionRedemptionLive,\n}\nfrom '${redemptionRuntimeModule}'\n;`,
        `export {\n  gatewayAssertionRedemptionPgClient,\n  GatewayAssertionRedemptionDatabaseLive\n} from '${redemptionRuntimeModule}';`,
        `export { GatewayAssertionRedemptionLive } from "${redemptionRuntimeModule}";`,
        `export { GatewayAssertionRedemptionLive } from '${redemptionRuntimeModule}'`,
      ];
      const planned = yield* Effect.forEach(
        spellings,
        (reexport) =>
          write(root, path.join(fixtureVerticalDirectory, facadeRelativePath), `${facadeOwner}\n${reexport}\n`).pipe(
            Effect.andThen(planBoundary(root)),
            Effect.map((mutations) => ({
              facade: contentOf(mutations, facadeRelativePath),
              files: plannedFiles(root, mutations),
            })),
          ),
        { concurrency: 1 },
      );
      expect(planned.map(({ files }) => files.includes(`update:${facadeRelativePath}`))).toEqual(
        spellings.map(() => true),
      );
      expect(planned.map((plan) => plan.facade)).toEqual(spellings.map(() => facade));
    }),
  ),
);

const rootRelativePath = path.join('api', 'index.ts');

const ownerWiredWith = (config: string, configImport: string) => `import { ${configImport} } from '@app/core-runtime';
import { GatewayAssertionRedemptionDatabaseLive, GatewayAssertionRedemptionLive, gatewayAssertionRedemptionPgClient } from './auth/gateway-assertion-redemption.ts';
import { PgClient } from '@effect/sql-pg';
import { Layer } from 'effect';
import { Reactivity } from 'effect/reactivity';
export const redemptionLive = GatewayAssertionRedemptionLive.pipe(
  Layer.provide(GatewayAssertionRedemptionDatabaseLive),
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Layer.mergeAll(${config}, Reactivity.layer)),
);
`;

it.live(
  'keeps a custom root that provides the redemption database and refuses one that does not, without mutation',
  () =>
    withBoundaryWorkspace((root) =>
      Effect.gen(function* customRootWiring() {
        yield* applyMutations(yield* planBoundary(root));
        const rootPath = path.join(root, fixtureVerticalDirectory, rootRelativePath);
        const facadePath = path.join(root, fixtureVerticalDirectory, facadeRelativePath);
        const seamFacade = yield* Effect.promise(() => readFile(facadePath, 'utf-8'));
        yield* writeLedgerMigration(root);

        const unwired = `import { GatewayAssertionRedemptionLive } from './auth/gateway-assertion-redemption.ts';\nexport const redemptionLive = GatewayAssertionRedemptionLive;\n`;
        yield* write(path.dirname(rootPath), path.basename(rootPath), unwired);
        const refusal = yield* Effect.flip(planBoundary(root));
        expect(refusal.message).toContain('custom API root');
        expect(refusal.message).toContain('GatewayAssertionRedemptionDatabaseLive');
        expect(yield* Effect.promise(() => readFile(rootPath, 'utf-8'))).toBe(unwired);
        expect(yield* Effect.promise(() => readFile(facadePath, 'utf-8'))).toBe(seamFacade);

        // The wiring named only in a comment and a string is no wiring: refused, nothing changes.
        const markerOnly = `import { GatewayAssertionRedemptionDatabaseLive, GatewayAssertionRedemptionLive } from './auth/gateway-assertion-redemption.ts';
// GatewayAssertionRedemptionLive.pipe(Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)), Reactivity.layer)
export const note = 'PgClient.layerFrom(gatewayAssertionRedemptionPgClient) DatabaseConfigLive Reactivity.layer';
export const redemptionLive = [GatewayAssertionRedemptionLive, GatewayAssertionRedemptionDatabaseLive];
`;
        // This audience redeems on the shared runtime login: another identity's request config is the wrong pool.
        const wrongConfig = ownerWiredWith(
          'makeDatabaseConfigLive(PARTY_REGISTRY_REQUEST_IDENTITY)',
          'makeDatabaseConfigLive, PARTY_REGISTRY_REQUEST_IDENTITY',
        );
        const withoutReactivity = ownerWiredWith('DatabaseConfigLive', 'DatabaseConfigLive').replace(
          'Layer.mergeAll(DatabaseConfigLive, Reactivity.layer)',
          'DatabaseConfigLive',
        );
        for (const incompatible of [markerOnly, wrongConfig, withoutReactivity]) {
          yield* write(path.dirname(rootPath), path.basename(rootPath), incompatible);
          const refused = yield* Effect.flip(planBoundary(root));
          expect(refused.message).toContain('custom API root');
          expect(yield* Effect.promise(() => readFile(rootPath, 'utf-8'))).toBe(incompatible);
          expect(yield* Effect.promise(() => readFile(facadePath, 'utf-8'))).toBe(seamFacade);
        }

        const ownerWired = ownerWiredWith('DatabaseConfigLive', 'DatabaseConfigLive');
        yield* write(path.dirname(rootPath), path.basename(rootPath), ownerWired);
        const upgrade = yield* planBoundary(root);
        expect(plannedFiles(root, upgrade)).toContain(`update:${facadeRelativePath}`);
        expect(plannedFiles(root, upgrade)).not.toContain(`update:${rootRelativePath}`);
        yield* applyMutations(upgrade);
        expect(yield* planBoundary(root)).toEqual([]);

        // After the ledger is dropped, the owner-wired root still composes a database the seam no longer exports.
        yield* writeLedgerDrop(root);
        expect((yield* Effect.flip(planBoundary(root))).message).toContain('no redemption ledger');
        expect(yield* Effect.promise(() => readFile(rootPath, 'utf-8'))).toBe(ownerWired);
      }),
    ),
);

/** Writes one facade, plans the boundary, and answers the refusal and whether the facade is still as written. */
const refusedFacadePlan = (root: string, facadePath: string) => (content: string) =>
  Effect.gen(function* refusedFacadePlanEffect() {
    yield* write(path.dirname(facadePath), path.basename(facadePath), content);
    const error = yield* Effect.flip(planBoundary(root));
    const fileSystem = yield* FileSystem.FileSystem;
    return { message: error.message, unchanged: (yield* fileSystem.readFileString(facadePath)) === content };
  });

it.live('refuses to overwrite a redemption facade the owner customized, without mutation', () =>
  withBoundaryWorkspace((root) =>
    Effect.gen(function* customizedFacade() {
      yield* writeLedgerMigration(root);
      const facadePath = path.join(root, fixtureVerticalDirectory, facadeRelativePath);
      const reexport = (names: string) => `${facadeOwner}\nexport {${names}} from '${redemptionRuntimeModule}';\n`;
      const customized = [
        `${reexport(' GatewayAssertionRedemptionLive ')}export const ownerRedemptionNote = 'owner';\n`,
        reexport(', GatewayAssertionRedemptionLive'),
        reexport(' GatewayAssertionRedemptionLive,, GatewayAssertionRedemptionDatabaseLive '),
        reexport(' GatewayAssertionRedemptionLive,, '),
        reexport(' GatewayAssertionRedemptionLive, GatewayAssertionRedemptionLive '),
        reexport(' GatewayAssertionRedemptionLive as OwnerRedemptionLive '),
        reexport(' '),
        reexport(','),
        `${facadeOwner}\nexport { GatewayAssertionRedemptionLive } from './owner-redemption.ts';\n`,
        `${facadeOwner}\nexport * from '${redemptionRuntimeModule}';\n`,
        `${facadeOwner}\nexport { GatewayAssertionRedemptionLive } from "${redemptionRuntimeModule}';\n`,
        `${facadeOwner}\nexport { GatewayAssertionRedemptionLive } from '${redemptionRuntimeModule}'\nexport const ownerRedemptionNote = 'owner';\n`,
      ];
      const outcomes = yield* Effect.forEach(customized, refusedFacadePlan(root, facadePath), { concurrency: 1 });
      expect(outcomes.map(({ unchanged }) => unchanged)).toEqual(customized.map(() => true));
      expect(outcomes.map(({ message }) => message.includes('refusing to overwrite existing business file'))).toEqual(
        customized.map(() => true),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

const regeneratedRuntime = (vertical: string) =>
  Effect.gen(function* regeneratedRuntimeEffect() {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = path.join(verticalsRoot, vertical);
    const target = path.join(directory, runtimeRelativePath);
    const manifestPath = path.join(directory, packageManifest);
    if (!(yield* fileSystem.exists(manifestPath))) {
      return [];
    }
    const { modernjs } = yield* Schema.decodeUnknownEffect(PackageAppIdSchema)(
      yield* fileSystem.readFileString(manifestPath),
    );
    const ledger = yield* discoverGatewayAssertionRedemptionLedger(directory, modernjs.appId);
    const exists = yield* fileSystem.exists(target);
    if (Option.isNone(ledger)) {
      expect(exists).toBe(false);
      return [];
    }
    const expected = yield* formatGeneratedMutationContent(
      target,
      renderGatewayAssertionRedemptionRuntime({ appId: modernjs.appId }, ledger.value.schema, ledger.value.sweep),
    );
    expect(yield* fileSystem.readFileString(target)).toBe(expected);
    return [vertical];
  });

it.live('every vertical redemption runtime is the generator output byte for byte', () =>
  Effect.gen(function* everyVerticalRegenerated() {
    const entries = yield* Effect.promise(() => readdir(verticalsRoot, { withFileTypes: true }));
    const verticals = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .toSorted();
    const regenerated = yield* Effect.forEach(verticals, regeneratedRuntime, { concurrency: 1 });
    expect(regenerated.flat()).toHaveLength(21);
  }).pipe(Effect.provide(NodeServices.layer)),
);
