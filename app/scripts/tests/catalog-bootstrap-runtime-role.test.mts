import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, Layer, Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';
import { parse } from 'libpg-query';
import { Reactivity } from 'effect/reactivity';

import { DATABASE_IDENTITIES } from '../../database/identity-enrollment.ts';
import {
  scriptedPgClientLayer,
  testSqlConnection,
} from '../../packages/core-runtime/src/testing/scripted-pg-client.ts';
import { grantSharedRuntimeRole, legacySharedEntries } from '../postgres/runtime-role-bootstrap.mts';
import { PRICING_RUNTIME_ROUTINE_SIGNATURES, PRICING_RUNTIME_TABLE_GRANTS } from '../postgres/runtime-role-grants.mts';
import { readMigrationStatements } from '../migration-reader.mts';
import { collectToolingProcess } from './tooling-process-fixture.mts';

const normalizeSql = (sql: string): string => sql.replaceAll('"', '').replaceAll(/\s+/gu, ' ').trim().toLowerCase();
const migrationGrants = (migration: string): readonly string[] =>
  readMigrationStatements(new URL('../../verticals/catalog/drizzle/', import.meta.url), migration)
    .map((statement) => normalizeSql(statement).replace(/;$/u, ''))
    .filter((statement) => /^(?:grant|revoke) /u.test(statement));
const ownerGrants = migrationGrants('20261021181412_catalog_gateway_assertion_redemptions');
// Catalog's standard symbol facts: the runtime reads them and only a migration writes them.
const referenceGrants = migrationGrants('20261217123903_standard-symbol-conversions');
const broadGrant = 'grant select, insert, update, delete on all tables in schema catalog to ontos_runtime';
const defaultGrant =
  'alter default privileges in schema catalog grant select, insert, update, delete on tables to ontos_runtime';

const expectOwnerGrants = (statements: readonly string[]): void => {
  expect(statements).toContain(broadGrant);
  expect(statements).toContain(defaultGrant);
  const ledgerGrants = statements.filter((statement) =>
    /^(?:grant|revoke) .* on table catalog\.gateway_assertion_redemptions /u.test(statement),
  );
  expect(ledgerGrants).toEqual(ownerGrants);
  const tableGrants = statements.filter((statement) =>
    /^(?:grant|revoke) .* on table catalog\.standard_symbol_conversions /u.test(statement),
  );
  expect(referenceGrants).toEqual([
    'revoke all on table catalog.standard_symbol_conversions from public, ontos_runtime',
    'grant select on table catalog.standard_symbol_conversions to ontos_runtime',
  ]);
  expect(tableGrants).toEqual(referenceGrants);
  for (const statement of [...ledgerGrants, ...tableGrants]) {
    expect(statements.indexOf(statement)).toBeGreaterThan(statements.indexOf(defaultGrant));
  }
};

const marketFenceGrants = [
  'revoke all on table commerce_market_catalog.market_retirement_admissions from public, ontos_runtime',
  'grant select, insert, update on table commerce_market_catalog.market_retirement_admissions to ontos_runtime',
];

const expectMarketFenceGrants = (statements: readonly string[]): void => {
  expect(
    statements.filter((statement) =>
      /^(?:grant|revoke) .* on table commerce_market_catalog\.market_retirement_admissions /u.test(statement),
    ),
  ).toEqual(marketFenceGrants);
  expect(statements).not.toContain('grant usage on schema commerce_market_catalog to ontos_runtime');
};

it.effect('bootstrap restores exact Catalog and Market table grants on every run', () =>
  Effect.gen(function* restoreOwnerGrants() {
    const legacy = Option.getOrThrow(Option.fromUndefinedOr(legacySharedEntries[0]));
    const statements: string[] = [];
    const available = new Set<unknown>([
      'catalog',
      'catalog.gateway_assertion_redemptions',
      'catalog.standard_symbol_conversions',
      'commerce_market_catalog',
      'commerce_market_catalog.market_retirement_admissions',
    ]);
    const connection = testSqlConnection((sql, values) =>
      Effect.sync(() => {
        statements.push(normalizeSql(sql));
        return values.length === 0 ? [] : [{ exists: available.has(values[0]) }];
      }),
    );
    const client = yield* Layer.build(
      scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    ).pipe(Effect.map((context) => Context.get(context, PgClient.PgClient)));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      statements.length = 0;
      yield* grantSharedRuntimeRole(client, legacy);
      expectOwnerGrants(statements);
      expectMarketFenceGrants(statements);
    }
    for (const absent of ['commerce_market_catalog', 'commerce_market_catalog.market_retirement_admissions']) {
      available.delete(absent);
      statements.length = 0;
      yield* grantSharedRuntimeRole(client, legacy);
      expectOwnerGrants(statements);
      expect(statements.some((statement) => statement.includes('on table commerce_market_catalog.'))).toBe(false);
      available.add(absent);
    }
  }),
);

it.effect('reconciles Pricing runtime grants in grouped statements instead of once per object', () =>
  Effect.gen(function* batchPricingGrantReconciliation() {
    const legacy = Option.getOrThrow(Option.fromUndefinedOr(legacySharedEntries[0]));
    const statements: string[] = [];
    let pricingQueries = 0;
    const connection = testSqlConnection((sql, values) =>
      Effect.sync(() => {
        const valueText = values.map(String).join(' ');
        if (sql.includes('pricing') || valueText.includes('pricing')) {
          pricingQueries += 1;
        }
        statements.push(normalizeSql(sql));
        if (sql.includes('pg_catalog.unnest($1::text[])') && sql.includes('to_regclass')) {
          return PRICING_RUNTIME_TABLE_GRANTS.map(({ table }) => ({ name: `pricing.${table}` }));
        }
        if (sql.includes('pg_catalog.unnest($1::text[])') && sql.includes('to_regprocedure')) {
          return PRICING_RUNTIME_ROUTINE_SIGNATURES.map((name) => ({ name }));
        }
        if (sql.startsWith('select pg_catalog.to_regclass($1)')) {
          return [{ exists: values[0] === 'pricing' || String(values[0]).startsWith('pricing.') }];
        }
        if (sql.startsWith('select exists(select 1 from pg_catalog.pg_namespace')) {
          return [{ exists: values[0] === 'pricing' }];
        }
        return [];
      }),
    );
    const client = yield* Layer.build(
      scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    ).pipe(Effect.map((context) => Context.get(context, PgClient.PgClient)));

    yield* grantSharedRuntimeRole(client, legacy);

    expect(pricingQueries).toBe(13);
    const pricingDdl = statements.filter(
      (statement) => statement.includes('pricing') && /^(?:grant|revoke)/u.test(statement),
    );
    expect(pricingDdl.filter((statement) => statement.startsWith('revoke all on table '))).toHaveLength(1);
    expect(
      pricingDdl.filter((statement) => statement.startsWith('grant ') && statement.includes(' on table ')),
    ).toHaveLength(5);
    expect(pricingDdl.filter((statement) => statement.startsWith('revoke all on function '))).toHaveLength(1);
    expect(pricingDdl.filter((statement) => statement.startsWith('grant execute on function '))).toHaveLength(1);
    const grants = pricingDdl.join(' ');
    for (const { table } of PRICING_RUNTIME_TABLE_GRANTS) {
      expect(grants).toContain(`pricing.${table}`);
    }
    for (const signature of PRICING_RUNTIME_ROUTINE_SIGNATURES) {
      expect(grants).toContain(signature);
    }
    for (const statement of pricingDdl) {
      const { stmts } = yield* Effect.promise(() => parse(statement));
      expect(stmts?.length).toBe(1);
    }
  }),
);

it.effect('schema revocation overrides an otherwise active table exception', () =>
  Effect.gen(function* revokedSchemaWins() {
    const schema = 'commerce_market_catalog';
    const table = `${schema}.market_retirement_admissions`;
    const legacy = Option.getOrThrow(Option.fromUndefinedOr(legacySharedEntries[0]));
    const operations: string[] = [];
    const connection = testSqlConnection((sql, values) =>
      Effect.sync(() => {
        if (values.length > 0) {
          return [{ exists: values[0] === schema || values[0] === table }];
        }
        const statement = sql.replaceAll('"', '').toLowerCase();
        if (statement === `revoke all on schema ${schema} from ${legacy.identity.role}`) {
          operations.push('revoke schema');
        }
        if (statement.includes(`on table ${schema}.`)) {
          operations.push(statement.startsWith('grant ') ? 'grant table' : 'revoke table');
        }
        return [];
      }),
    );
    const client = yield* Layer.build(
      scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    ).pipe(Effect.map((context) => Context.get(context, PgClient.PgClient)));
    yield* grantSharedRuntimeRole(client, legacy);
    expect(operations).toContain('grant table');
    operations.length = 0;
    yield* grantSharedRuntimeRole(client, { ...legacy, revokedSchemas: [...legacy.revokedSchemas, schema] });
    expect(operations).toEqual(['revoke schema']);
  }),
);

const url = (user: string, password = 'fixture') => `postgres://${user}:${password}@127.0.0.1:1/catalog`;
const bootstrapScript = fileURLToPath(new URL('../postgres/bootstrap-runtime-role.mts', import.meta.url));
const appRoot = fileURLToPath(new URL('../../', import.meta.url));
it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'the bootstrap CLI connects only once every enrolled login credential carries its password',
    () =>
      Effect.gen(function* bootstrapCliCredentials() {
        // Stop the child at the first client socket, before it can reach a database.
        const connectionAttempt = 73;
        const probe = `import { subscribe } from 'node:diagnostics_channel';
        subscribe('net.client.socket', () => process.exit(${connectionAttempt}));`;
        const run = (withoutPassword?: string) =>
          collectToolingProcess(
            ChildProcess.make(
              process.execPath,
              ['--no-warnings', '--import', `data:text/javascript,${encodeURIComponent(probe)}`, bootstrapScript],
              {
                cwd: appRoot,
                env: Object.fromEntries<string>([
                  ['DATABASE_ADMIN_URL', url('admin')] as const,
                  ['DATABASE_LOGIN_ROLE_POLICY', 'reconcile'] as const,
                  ...DATABASE_IDENTITIES.map(({ id, role, urlKey }): [string, string] => [
                    urlKey,
                    url(role, id === withoutPassword ? '' : 'fixture'),
                  ]),
                ]),
                extendEnv: false,
                stderr: 'pipe',
                stdin: 'ignore',
                stdout: 'pipe',
              },
            ),
          ).pipe(Effect.scoped);

        const missingPassword = yield* run('party_registry_request');
        expect(missingPassword.status).toBe(1);
        const complete = yield* run();
        expect(complete.status).toBe(connectionAttempt);
      }),
    60_000,
  );
});
