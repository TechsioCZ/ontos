import { mkdtemp, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Context, Effect, FileSystem, Layer, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import type { SqlClient } from 'effect/sql';
import { TestClock } from 'effect/testing';

import { GatewayAssertionRedemptionService } from '../../../packages/core-runtime/src/auth/gateway-assertion-redemption.ts';
import type { GatewayAssertionRedemptionInput } from '../../../packages/core-runtime/src/auth/gateway-assertion-redemption.ts';
import {
  scriptedPgClientLayer,
  testSqlConnection,
} from '../../../packages/core-runtime/src/testing/scripted-pg-client.ts';
import {
  GatewayAssertionRedemptionDatabase,
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive,
  makeGatewayAssertionRedemption,
  sweepExpiredGatewayAssertionRedemptions,
} from '../../../verticals/commerce-search/src/auth/gateway-assertion-redemption-runtime.ts';
import {
  discoverGatewayAssertionRedemptionLedger,
  planActionBoundaryScaffold,
  renderGatewayAssertionRedemptionFacade,
  renderGatewayAssertionRedemptionRuntime,
} from '../microvertical-action-boundary/scaffold.mts';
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
const INSERT_STATEMENT = `INSERT INTO ${ledgerTable} (audience, expires_at, issuer, jti) SELECT $1, to_timestamp($2::double precision), $3, $4::uuid WHERE clock_timestamp() < to_timestamp($5::double precision) ON CONFLICT DO NOTHING RETURNING clock_timestamp() < to_timestamp($6::double precision) AS accepted`;
/** The complete direct sweep statement, whitespace-normalized as the scripted client records it. */
const SWEEP_STATEMENT = `DELETE FROM ${ledgerTable} WHERE ctid = ANY (ARRAY ( SELECT ctid FROM ${ledgerTable} WHERE expires_at < statement_timestamp() - make_interval(secs => $1::double precision) ORDER BY expires_at LIMIT $2::integer )) RETURNING true AS swept`;
/** The complete routine sweep statement of an owner whose ledger is restricted. */
const ROUTINE_SWEEP_STATEMENT = `SELECT "${ledgerSchema}"."sweep_expired_gateway_assertion_redemptions"($1::double precision, $2::integer) AS swept`;

const normalizeStatement = (sql: string): string => sql.replaceAll(/\s+/gu, ' ').trim();

interface LedgerRow {
  readonly expiresAtEpochSeconds: number;
  readonly key: string;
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

/**
 * A PostgreSQL stand-in for one audience ledger: the unique (issuer, audience, jti) key, the database
 * clock before the insert and after it, and the ordered expiry index the sweep descends. It answers only
 * the two complete statements of the generated runtime; any other text dies as unexpected.
 */
const makeLedger = () => {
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
    rows.set(key, { expiresAtEpochSeconds: Number(expiresAt), key });
    return [{ accepted: clock.afterInsertEpochSeconds < Number(confirmedUntil) }];
  };
  const sweep = (params: readonly unknown[]) => {
    const [retention, batch] = params;
    const swept = [...rows.values()]
      .filter((row) => row.expiresAtEpochSeconds < clock.epochSeconds - Number(retention))
      .toSorted((left, right) => left.expiresAtEpochSeconds - right.expiresAtEpochSeconds)
      .slice(0, Number(batch));
    for (const row of swept) {
      rows.delete(row.key);
    }
    return swept.map(() => ({ swept: true }));
  };
  const execute = (sql: string, params: readonly unknown[]) => {
    statements.push({ params, sql });
    const statement = normalizeStatement(sql);
    if (statement === INSERT_STATEMENT) {
      return Effect.sync(() => insert(params)).pipe(Effect.tap(() => delivery.beforeAnswer));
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
    ledger.rows.set(key, { expiresAtEpochSeconds: expiresAt, key });
  }
};

const ledgerClient = (ledger: Pick<Ledger, 'pgClient'>) =>
  GatewayAssertionRedemptionDatabase.pipe(
    Effect.map(({ client }) => client),
    Effect.provide(GatewayAssertionRedemptionDatabaseLive.pipe(Layer.provide(ledger.pgClient))),
  );

const consume = (ledger: Ledger, input: GatewayAssertionRedemptionInput = assertion) =>
  ledgerClient(ledger).pipe(Effect.flatMap((client) => makeGatewayAssertionRedemption(client).consume(input)));

const sweepOnce = (ledger: Ledger) =>
  ledgerClient(ledger).pipe(Effect.flatMap(sweepExpiredGatewayAssertionRedemptions));

const refusal = (ledger: Ledger, input: GatewayAssertionRedemptionInput = assertion) =>
  consume(ledger, input).pipe(
    Effect.flip,
    Effect.map((error) => error._tag),
  );

const sweepStatements = (ledger: Ledger) =>
  ledger.statements.filter(({ sql }) => normalizeStatement(sql) === SWEEP_STATEMENT);

it.effect('redeems an assertion with exactly one insert-once statement and refuses its replay', () =>
  Effect.gen(function* redeemOnce() {
    const ledger = makeLedger();
    yield* TestClock.setTime(localNowMillis);

    yield* consume(ledger);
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

    expect(yield* refusal(ledger)).toBe(replayTag);
    expect(ledger.statements).toHaveLength(2);
    expect(ledger.rows.size).toBe(1);
  }),
);

it.effect('refuses an assertion past expiry plus skew on the local clock without a statement', () =>
  Effect.gen(function* refuseLocallyExpired() {
    const ledger = makeLedger();
    yield* TestClock.setTime(deadlineMillis);

    expect(yield* refusal(ledger)).toBe(replayTag);
    expect(ledger.statements).toHaveLength(0);
  }),
);

it.effect('refuses another audience without a statement', () =>
  Effect.gen(function* refuseAudience() {
    const ledger = makeLedger();
    yield* TestClock.setTime(localNowMillis);

    expect(yield* refusal(ledger, { ...assertion, audience: 'catalog' })).toBe(replayTag);
    expect(ledger.statements).toHaveLength(0);
  }),
);

it.effect('lets the database clock decide expiry before the insert and after it', () =>
  Effect.gen(function* databaseTimeExpiry() {
    yield* TestClock.setTime(localNowMillis);

    const expiredInDatabase = makeLedger();
    expiredInDatabase.clock.epochSeconds = acceptedUntilEpochSeconds;
    expiredInDatabase.clock.afterInsertEpochSeconds = acceptedUntilEpochSeconds;
    expect(yield* refusal(expiredInDatabase)).toBe(replayTag);
    expect(expiredInDatabase.statements).toHaveLength(1);
    expect(expiredInDatabase.rows.size).toBe(0);

    const completedLate = makeLedger();
    completedLate.clock.epochSeconds = acceptedUntilEpochSeconds - 1;
    completedLate.clock.afterInsertEpochSeconds = acceptedUntilEpochSeconds;
    expect(yield* refusal(completedLate)).toBe(replayTag);
    expect(completedLate.statements).toHaveLength(1);
    expect(completedLate.rows.size).toBe(1);
  }),
);

it.effect('refuses a redemption whose accepted answer is delivered at the local deadline', () =>
  Effect.gen(function* deliveredAtDeadline() {
    const ledger = makeLedger();
    ledger.delivery.beforeAnswer = TestClock.setTime(deadlineMillis);
    yield* TestClock.setTime(deadlineMillis - 1000);

    expect(yield* refusal(ledger)).toBe(replayTag);
    expect(ledger.statements).toHaveLength(1);
    expect(ledger.rows.size).toBe(1);
  }),
);

it.effect('accepts a redemption whose answer is delivered one millisecond before the local deadline', () =>
  Effect.gen(function* deliveredBeforeDeadline() {
    const ledger = makeLedger();
    ledger.delivery.beforeAnswer = TestClock.setTime(deadlineMillis - 1);
    yield* TestClock.setTime(deadlineMillis - 1000);

    yield* consume(ledger);
    expect(ledger.statements).toHaveLength(1);
    expect(ledger.rows.size).toBe(1);
  }),
);

it.effect('maps a ledger answer it cannot decode to redemption unavailability', () =>
  Effect.gen(function* unavailableLedger() {
    yield* TestClock.setTime(localNowMillis);
    const ledger = {
      ...makeLedger(),
      pgClient: scriptedPgClientLayer(
        Effect.succeed(testSqlConnection(() => Effect.succeed([{ accepted: 'yes' }]))),
      ).pipe(Layer.provideMerge(Reactivity.layer)),
    };

    expect(yield* refusal(ledger)).toBe('GatewayAssertionRedemptionUnavailableError');
  }),
);

it.effect('sweeps only nonces past expiry, skew and the in-flight bound, one bounded batch at a time', () =>
  Effect.gen(function* boundedSweep() {
    const ledger = makeLedger();
    const retainedExpiries = [databaseNowEpochSeconds - retentionSeconds, databaseNowEpochSeconds - skewSeconds];
    seedRows(ledger, [
      ...Array.from({ length: 1500 }, (_, offset) => databaseNowEpochSeconds - retentionSeconds - 1 - offset),
      ...retainedExpiries,
    ]);

    const swept = [yield* sweepOnce(ledger), yield* sweepOnce(ledger), yield* sweepOnce(ledger)];

    expect(swept).toEqual([sweepBatch, 500, 0]);
    expect(ledger.statements.map(({ params }) => params)).toEqual(
      Array.from({ length: 3 }, () => [retentionSeconds, sweepBatch]),
    );
    expect(ledger.statements.map(({ sql }) => normalizeStatement(sql))).toEqual(
      Array.from({ length: 3 }, () => SWEEP_STATEMENT),
    );
    expect(
      [...ledger.rows.values()].map((row) => row.expiresAtEpochSeconds).toSorted((left, right) => left - right),
    ).toEqual(retainedExpiries);
  }),
);

it.effect('sweeps in the background of the redemption layer, never on the request path', () =>
  Effect.gen(function* backgroundSweep() {
    const ledger = makeLedger();
    yield* TestClock.setTime(localNowMillis);
    yield* Effect.scoped(
      Effect.gen(function* useRedemptionLayer() {
        const context = yield* Layer.build(
          GatewayAssertionRedemptionLive.pipe(
            Layer.provide(GatewayAssertionRedemptionDatabaseLive),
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

it.effect('renders the routine sweep of a restricted ledger with the same redemption and no delete', () =>
  Effect.sync(() => {
    const ledgerForm = renderGatewayAssertionRedemptionRuntime(fixtureVertical, ledgerSchema, 'ledger');
    const routineForm = renderGatewayAssertionRedemptionRuntime(fixtureVertical, ledgerSchema, 'routine');
    const direct = renderedSweepSection(ledgerForm);
    const routine = renderedSweepSection(routineForm);

    expect(routineForm).not.toContain('DELETE');
    expect(routine.before).toBe(direct.before);
    expect(routine.after).toBe(direct.after);
    expect(routine.before).toContain('INSERT INTO');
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

const ledgerMigrationFile = 'drizzle/0000_ledger/migration.sql';
const sweepMigrationFile = 'drizzle/0001_sweep/migration.sql';
const contactsLedgerMigrationFile = 'drizzle-contacts/0000_ledger/migration.sql';
const ledgerMigration = (schema: string) =>
  `CREATE TABLE "${schema}"."gateway_assertion_redemptions" (\n\t"audience" text NOT NULL\n);\n`;
const routineMigration = (schema: string, replace: boolean) =>
  `CREATE ${replace ? 'OR REPLACE ' : ''}FUNCTION "${schema}"."sweep_expired_gateway_assertion_redemptions"(retention_seconds double precision, batch integer) RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;\n`;

const withTemporaryDirectory = withCreatedFixture(
  Effect.promise(() => mkdtemp(path.join(tmpdir(), 'ontos-redemption-generator-'))),
);

type GeneratedSweep = (client: SqlClient.SqlClient) => Effect.Effect<number, unknown>;

const GeneratedSweepModuleSchema = Schema.Struct({
  sweepExpiredGatewayAssertionRedemptions: Schema.declare<GeneratedSweep>((value): value is GeneratedSweep =>
    Predicate.isFunction(value),
  ),
});

/**
 * The routine sweep exactly as the generator renders it, written as a module beside the workspace Effect with
 * the constants the generated runtime binds, so its handling of the routine's answer runs instead of being read.
 */
const renderedRoutineSweep = (directory: string) =>
  Effect.gen(function* renderRoutineSweep() {
    const { section } = renderedSweepSection(
      renderGatewayAssertionRedemptionRuntime(fixtureVertical, ledgerSchema, 'routine'),
    );
    yield* Effect.promise(() =>
      symlink(path.join(verticalsRoot, fixtureAppId, 'node_modules'), path.join(directory, 'node_modules'), 'dir'),
    );
    yield* write(directory, packageManifest, '{ "type": "module" }\n');
    const sweepModule = path.join('src', 'routine-sweep.ts');
    yield* write(
      directory,
      sweepModule,
      `import { Effect, Schema } from 'effect';
import type { SqlClient } from 'effect/sql';

const RETENTION_SECONDS = ${retentionSeconds};
const SWEEP_BATCH = ${sweepBatch};

${section}`,
    );
    const generated = yield* Schema.decodeUnknownEffect(GeneratedSweepModuleSchema)(
      yield* Effect.promise(() => import(pathToFileURL(path.join(directory, sweepModule)).href)),
    );
    return generated.sweepExpiredGatewayAssertionRedemptions;
  });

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
  withTemporaryDirectory((directory) =>
    Effect.gen(function* routineSweepAnswer() {
      const sweep = yield* renderedRoutineSweep(directory);
      const sweepWith = (ledger: ReturnType<typeof routineLedger>) =>
        ledgerClient(ledger).pipe(Effect.flatMap((client) => sweep(client)));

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

const discoveredSweep = (directory: string) =>
  discoverGatewayAssertionRedemptionLedger(directory).pipe(Effect.provide(NodeServices.layer));

it.live('discovers the sweep form of the ledger from the committed migrations', () =>
  Effect.gen(function* discoverSweepForm() {
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* ledgerOnly() {
        yield* write(directory, ledgerMigrationFile, ledgerMigration(ledgerSchema));
        expect(yield* discoveredSweep(directory)).toEqual(Option.some({ schema: ledgerSchema, sweep: 'ledger' }));
        yield* write(directory, sweepMigrationFile, routineMigration(ledgerSchema, false));
        expect(yield* discoveredSweep(directory)).toEqual(Option.some({ schema: ledgerSchema, sweep: 'routine' }));
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* namedMigrationRoot() {
        yield* write(directory, contactsLedgerMigrationFile, ledgerMigration('contacts'));
        yield* write(directory, 'drizzle-contacts/0001_sweep/migration.sql', routineMigration('contacts', true));
        expect(yield* discoveredSweep(directory)).toEqual(Option.some({ schema: 'contacts', sweep: 'routine' }));
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* foreignRoutine() {
        yield* write(directory, ledgerMigrationFile, ledgerMigration(ledgerSchema));
        yield* write(directory, sweepMigrationFile, routineMigration('public', false));
        const error = yield* Effect.flip(discoveredSweep(directory));
        expect(error.message).toContain('public');
        expect(error.message).toContain(ledgerSchema);
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* newlineBeforeQuotedName() {
        yield* write(directory, ledgerMigrationFile, ledgerMigration(ledgerSchema));
        yield* write(
          directory,
          sweepMigrationFile,
          `CREATE OR REPLACE FUNCTION\n\t"${ledgerSchema}" /* owner schema */ .\n"sweep_expired_gateway_assertion_redemptions" -- bounded\n(retention_seconds double precision, batch integer) RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;\n`,
        );
        expect(yield* discoveredSweep(directory)).toEqual(Option.some({ schema: ledgerSchema, sweep: 'routine' }));
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* carriageReturnEndsLineComment() {
        yield* write(directory, ledgerMigrationFile, ledgerMigration(ledgerSchema));
        yield* write(directory, sweepMigrationFile, `-- sweep\r${routineMigration(ledgerSchema, false)}`);
        expect(yield* discoveredSweep(directory)).toEqual(Option.some({ schema: ledgerSchema, sweep: 'routine' }));
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* commentedOutRoutine() {
        yield* write(directory, ledgerMigrationFile, ledgerMigration(ledgerSchema));
        yield* write(
          directory,
          sweepMigrationFile,
          [
            `-- ${routineMigration(ledgerSchema, false)}`,
            `/* retired: /* nested */ ${routineMigration(ledgerSchema, true)} */\n`,
            `COMMENT ON TABLE "${ledgerSchema}"."gateway_assertion_redemptions" IS 'see ${routineMigration(ledgerSchema, false).trim()}';\n`,
            `DO $body$ BEGIN EXECUTE '${routineMigration(ledgerSchema, false).trim()}'; END $body$;\n`,
            `SELECT E'it\\'s ${routineMigration(ledgerSchema, false).trim()}';\n`,
          ].join(''),
        );
        expect(yield* discoveredSweep(directory)).toEqual(Option.some({ schema: ledgerSchema, sweep: 'ledger' }));
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* continuedEscapeString() {
        yield* write(directory, contactsLedgerMigrationFile, ledgerMigration('contacts'));
        yield* write(
          directory,
          'drizzle-contacts/0001_example/migration.sql',
          `SELECT E'example:'\n'owner\\'; CREATE FUNCTION contacts.sweep_expired_gateway_assertion_redemptions()';\n`,
        );
        expect(yield* discoveredSweep(directory)).toEqual(Option.some({ schema: 'contacts', sweep: 'ledger' }));
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* routineAcrossBreakpoint() {
        yield* write(directory, ledgerMigrationFile, ledgerMigration(ledgerSchema));
        yield* write(
          directory,
          sweepMigrationFile,
          `SELECT 1\n--> statement-breakpoint\n${routineMigration(ledgerSchema, false)}--> statement-breakpoint\n`,
        );
        expect(yield* discoveredSweep(directory)).toEqual(Option.some({ schema: ledgerSchema, sweep: 'routine' }));
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* procedureIsNoSweep() {
        yield* write(directory, ledgerMigrationFile, ledgerMigration(ledgerSchema));
        yield* write(
          directory,
          sweepMigrationFile,
          `CREATE PROCEDURE "${ledgerSchema}"."sweep_expired_gateway_assertion_redemptions"() LANGUAGE sql AS $$ SELECT 0 $$;\n`,
        );
        expect(yield* discoveredSweep(directory)).toEqual(Option.some({ schema: ledgerSchema, sweep: 'ledger' }));
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* unparseableMigration() {
        yield* write(directory, ledgerMigrationFile, ledgerMigration(ledgerSchema));
        yield* write(directory, sweepMigrationFile, `/* unterminated ${routineMigration(ledgerSchema, false)}`);
        const error = yield* Effect.flip(discoveredSweep(directory));
        expect(error.message).toContain('failed to parse');
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* commentedOutLedger() {
        yield* write(directory, ledgerMigrationFile, `/* ${ledgerMigration('retired')} */\n`);
        expect(yield* discoveredSweep(directory)).toEqual(Option.none());
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* foreignRoutineAcrossLines() {
        yield* write(directory, ledgerMigrationFile, ledgerMigration(ledgerSchema));
        yield* write(
          directory,
          sweepMigrationFile,
          `-- the owner sweep\nCREATE\nFUNCTION\n"public"."sweep_expired_gateway_assertion_redemptions"\n(retention_seconds double precision, batch integer) RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;\n`,
        );
        const error = yield* Effect.flip(discoveredSweep(directory));
        expect(error.message).toContain('public');
        expect(error.message).toContain(ledgerSchema);
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* twoLedgers() {
        yield* write(directory, ledgerMigrationFile, ledgerMigration(ledgerSchema));
        yield* write(
          directory,
          'drizzle/0001_ledger/migration.sql',
          `CREATE TABLE IF NOT EXISTS\n${ledgerMigration('other').slice('CREATE TABLE '.length)}`,
        );
        const error = yield* Effect.flip(discoveredSweep(directory));
        expect(error.message).toContain('more than one');
      }),
    );
    yield* withTemporaryDirectory((directory) =>
      Effect.gen(function* routineWithoutLedger() {
        yield* write(directory, 'drizzle/0000_sweep/migration.sql', routineMigration(ledgerSchema, false));
        const error = yield* Effect.flip(discoveredSweep(directory));
        expect(error.message).toContain(ledgerSchema);
      }),
    );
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
        ? Effect.die(`unexpected deletion: ${mutation.path}`)
        : write(path.dirname(mutation.path), path.basename(mutation.path), mutation.content),
    { discard: true },
  );

const writeLedgerMigration = (root: string) =>
  write(
    root,
    path.join(fixtureVerticalDirectory, 'drizzle', '0000_redemption', 'migration.sql'),
    ledgerMigration(ledgerSchema),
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
          renderGatewayAssertionRedemptionRuntime(fixtureVertical, ledgerSchema, 'ledger'),
        ),
      );
      const { dependencies } = yield* Schema.decodeUnknownEffect(PackageDependenciesSchema)(
        contentOf(runtime, packageManifest),
      );
      expect(dependencies['@effect/sql-pg']).toBe('4.1.4');
      yield* applyMutations(runtime);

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
    const ledger = yield* discoverGatewayAssertionRedemptionLedger(directory);
    const exists = yield* fileSystem.exists(target);
    if (Option.isNone(ledger)) {
      expect(exists).toBe(false);
      return [];
    }
    const { modernjs } = yield* Schema.decodeUnknownEffect(PackageAppIdSchema)(
      yield* fileSystem.readFileString(path.join(directory, packageManifest)),
    );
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
