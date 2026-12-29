import { DATABASE_IDENTITIES, APP_DATABASE_IDENTITY_ENROLLMENT } from '../../database/identity-enrollment.ts';
import { PARTY_REGISTRY_REQUEST_IDENTITY } from '@app/party-registry-identity-contracts';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Array as EffectArray, Effect, Option, Order, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';
import type { SqlError } from 'effect/sql/SqlError';

import { findPostgresFailure } from '../../packages/core-runtime/src/database/postgres-failure.ts';
import { loadDatabaseIdentityConnections } from '../../packages/core-runtime/src/db/config.ts';
import {
  BEARER_ASSERTION_ROLE_SETTINGS,
  SHARED_RUNTIME_IDENTITY,
} from '../../packages/core-runtime/src/db/database-identities.ts';
import { makeTestPgClient } from '../../packages/core-runtime/tests/support/database.ts';
import { collectToolingProcess } from '../tests/tooling-process-fixture.mts';

const workspaceRoot = fileURLToPath(new URL('../..', import.meta.url));
const pricingOwner = 'pricing';
const storefrontOwner = 'storefront-registry';
const owners = [pricingOwner, storefrontOwner] as const;
const bootstrapScript = 'scripts/postgres/bootstrap-runtime-role.mts';
const pricingTable = 'pricing.currency_support_roots';
const tenantId = randomUUID();
const legalEntityId = randomUUID();
const otherScopeId = randomUUID();
const effectiveFrom = '2026-09-01T00:00:00.000Z';
const nextEffectiveFrom = '2026-09-02T00:00:00.000Z';
const pricingContext = {
  cartId: 'acl-proof-cart',
  channelId: 'B2B',
  contextRevision: 'acl-proof-context',
  marketId: 'acl-proof-market',
  storefrontId: 'acl-proof-storefront',
  subjectFingerprint: 'acl-proof-subject',
};

type Environment = Readonly<Record<string, string> & { DATABASE_ADMIN_URL: string; DATABASE_URL: string }>;

const databaseUrl = (connectionString: string, database: string): string => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.href;
};

const runCommand = (executable: string, args: readonly string[], env: Environment, cwd = workspaceRoot) =>
  collectToolingProcess(
    ChildProcess.make(executable, args, { cwd, env, extendEnv: true, stderr: 'pipe', stdin: 'ignore', stdout: 'pipe' }),
  ).pipe(Effect.scoped, Effect.timeout('30 seconds'));

const runScript = (script: string, env: Environment) =>
  runCommand(process.execPath, [path.join(workspaceRoot, script)], env);

const expectScriptSuccess = Effect.fn('MigratorRuntimeAccess.expectScriptSuccess')(function* expectScriptSuccessEffect(
  script: string,
  env: Environment,
) {
  const result = yield* runScript(script, env);
  expect(result.status, result.stderr).toBe(0);
});

const expectVerifierFailure = Effect.fn('MigratorRuntimeAccess.expectVerifierFailure')(
  function* expectVerifierFailureEffect(owner: (typeof owners)[number], env: Environment) {
    const result = yield* runScript(`verticals/${owner}/scripts/verify-db-schema.mts`, env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('inventory mismatch');
  },
);

const inScope = <Value, Failure>(
  runtime: PgClient.PgClient,
  scopeTenantId: string,
  scopeLegalEntityId: string,
  operation: Effect.Effect<Value, Failure>,
) =>
  Effect.gen(function* scopedOperation() {
    yield* runtime.unsafe(
      "select set_config('ontos.tenant_id', $1, true), set_config('ontos.legal_entity_id', $2, true)",
      [scopeTenantId, scopeLegalEntityId],
    );
    return yield* operation;
  }).pipe(runtime.withTransaction);

const denied = <A, R>(operation: Effect.Effect<A, SqlError, R>) =>
  operation.pipe(
    Effect.flip,
    Effect.map((failure) => expect(Option.getOrUndefined(findPostgresFailure(failure))?.code).toBe('42501')),
  );

const setCurrencies = (runtime: PgClient.PgClient, generation: number) =>
  runtime.unsafe<{ readonly result: unknown }>(
    'select result from pricing.set_supported_currencies($1::uuid, $2::uuid, $3::jsonb)',
    [
      tenantId,
      legalEntityId,
      JSON.stringify({
        ...pricingContext,
        actionInvocationId: randomUUID(),
        actorPrincipalId: randomUUID(),
        effectiveFrom: generation === 0 ? effectiveFrom : nextEffectiveFrom,
        expectedGeneration: generation,
        reason: 'Prove exact invoker privileges under forced RLS.',
        supportedCurrencies: generation === 0 ? ['CZK'] : ['CZK', 'EUR'],
      }),
    ],
  );

const readCurrencies = (runtime: PgClient.PgClient) =>
  runtime.unsafe<{ readonly result: unknown }>(
    'select result from pricing.read_current_supported_currencies($1::uuid, $2::uuid, $3::jsonb)',
    [tenantId, legalEntityId, JSON.stringify({ ...pricingContext, effectiveAt: nextEffectiveFrom })],
  );

const verifyRuntimeCalls = Effect.fn('MigratorRuntimeAccess.verifyRuntimeCalls')(function* verifyRuntimeCallsEffect(
  runtime: PgClient.PgClient,
) {
  const written = yield* inScope(runtime, tenantId, legalEntityId, setCurrencies(runtime, 0));
  expect(written[0]?.result).toMatchObject({ actualGeneration: 1, outcome: 'APPLIED' });
  const current = yield* inScope(runtime, tenantId, legalEntityId, readCurrencies(runtime));
  expect(current[0]?.result).toMatchObject({ generation: 1, supportedCurrencies: ['CZK'] });
  for (const [scopeTenant, scopeEntity] of [
    [otherScopeId, legalEntityId],
    [tenantId, otherScopeId],
  ] as const) {
    yield* denied(inScope(runtime, scopeTenant, scopeEntity, readCurrencies(runtime)));
    yield* denied(inScope(runtime, scopeTenant, scopeEntity, setCurrencies(runtime, 0)));
  }
  yield* denied(inScope(runtime, tenantId, legalEntityId, runtime.unsafe(`delete from ${pricingTable}`)));
  const storefront = yield* inScope(
    runtime,
    tenantId,
    '',
    runtime.unsafe<{ readonly payload: unknown }>(
      'select payload from storefront_registry.register_storefront_application($1::uuid, $2::jsonb)',
      [
        tenantId,
        JSON.stringify({
          actionInvocationId: randomUUID(),
          allowedChannels: ['B2B'],
          allowedOrigins: [],
          effectiveInterval: { effectiveFrom, effectiveTo: null },
          lifecycle: 'ACTIVE',
          principalId: randomUUID(),
          reason: 'Prove definer access without raw table grants.',
          recordedAt: effectiveFrom,
          storefrontAppId: 'acl-proof-app',
        }),
      ],
    ),
  );
  yield* Schema.decodeUnknownEffect(Schema.Struct({ _tag: Schema.Literal('created'), changed: Schema.Literal(true) }))(
    storefront[0]?.payload,
  );
  const read = yield* inScope(
    runtime,
    tenantId,
    '',
    runtime.unsafe<{ readonly payload: unknown }>(
      'select payload from storefront_registry.read_current_storefront_application($1::uuid, $2::jsonb)',
      [tenantId, JSON.stringify({ effectiveAt: nextEffectiveFrom, storefrontAppId: 'acl-proof-app' })],
    ),
  );
  yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      _tag: Schema.Literal('found'),
      current: Schema.Struct({ lifecycle: Schema.Literal('ACTIVE'), revision: Schema.Literal(1) }),
    }),
  )(read[0]?.payload);
  yield* denied(
    inScope(runtime, tenantId, '', runtime.unsafe('select * from storefront_registry.storefront_applications')),
  );
});

const verifyOwner = (owner: (typeof owners)[number], env: Environment) =>
  expectScriptSuccess(`verticals/${owner}/scripts/verify-db-schema.mts`, env);

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect('D1 owner migrations alone grant exact runtime access, and readiness rejects drift', () =>
    Effect.gen(function* migratorRuntimeAccess() {
      const connections = yield* loadDatabaseIdentityConnections({ enrollment: APP_DATABASE_IDENTITY_ENROLLMENT });
      const admin = yield* makeTestPgClient(connections.admin.connectionString);
      // Only this uniquely named test database is created, mutated and removed.
      const database = `ontos_acl_${randomUUID().replaceAll('-', '')}`;
      yield* Effect.acquireRelease(admin.unsafe(`create database "${database}"`), () =>
        admin.unsafe(`drop database "${database}" with (force)`).pipe(Effect.orDie),
      );
      // The bootstrap provisions every database identity, so each login targets the throwaway database.
      const sharedConnection = connections.runtime[SHARED_RUNTIME_IDENTITY.id];
      assert.isOk(sharedConnection !== undefined);
      const env: Environment = {
        ...Object.fromEntries(
          DATABASE_IDENTITIES.map(({ id, urlKey }) => {
            const connection = connections.runtime[id];
            assert.isOk(connection !== undefined, `The enrolled ${id} database connection must be present`);
            return [urlKey, databaseUrl(connection.connectionString, database)];
          }),
        ),
        DATABASE_ADMIN_URL: databaseUrl(connections.admin.connectionString, database),
        DATABASE_LOGIN_ROLE_POLICY: 'initialize-local',
        DATABASE_URL: databaseUrl(sharedConnection.connectionString, database),
        ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'development',
      };
      // The deployment bootstraps the role before owner migrations; its fixed schema list does not
      // cover these owners, so every grant verified below must come from the owner migrations.
      yield* expectScriptSuccess(bootstrapScript, env);
      for (const owner of owners) {
        const directory = path.join(workspaceRoot, 'verticals', owner);
        const migration = yield* runCommand(
          path.join(directory, 'node_modules/.bin/drizzle-kit'),
          ['migrate', '--config', 'drizzle.config.ts'],
          env,
          directory,
        );
        expect(migration.status, migration.stderr).toBe(0);
        yield* verifyOwner(owner, env);
      }
      const isolatedAdmin = yield* makeTestPgClient(env.DATABASE_ADMIN_URL);
      const runtime = yield* makeTestPgClient(env.DATABASE_URL);
      yield* verifyRuntimeCalls(runtime);
      for (const [owner, schema] of [
        [pricingOwner, 'pricing'],
        [storefrontOwner, 'storefront_registry'],
      ] as const) {
        yield* isolatedAdmin.unsafe(`revoke usage on schema ${schema} from ontos_runtime`);
        yield* expectVerifierFailure(owner, env);
        yield* isolatedAdmin.unsafe(`grant usage on schema ${schema} to ontos_runtime`);
        yield* verifyOwner(owner, env);
      }
      yield* isolatedAdmin.unsafe(`revoke select on ${pricingTable} from ontos_runtime`);
      yield* expectVerifierFailure(pricingOwner, env);
      yield* denied(inScope(runtime, tenantId, legalEntityId, readCurrencies(runtime)));
      yield* isolatedAdmin.unsafe(`grant select on ${pricingTable} to ontos_runtime`);
      yield* verifyOwner(pricingOwner, env);
      yield* isolatedAdmin.unsafe(`grant delete on ${pricingTable} to ontos_runtime`);
      yield* expectVerifierFailure(pricingOwner, env);
      yield* isolatedAdmin.unsafe(`revoke delete on ${pricingTable} from ontos_runtime`);
      yield* isolatedAdmin.unsafe('grant create on schema storefront_registry to ontos_runtime');
      yield* expectVerifierFailure(storefrontOwner, env);
      yield* isolatedAdmin.unsafe('revoke create on schema storefront_registry from ontos_runtime');
      for (const owner of owners) {
        yield* verifyOwner(owner, env);
      }
      // A bootstrap re-run discards role settings that drifted outside the manifest.
      const partyRole = PARTY_REGISTRY_REQUEST_IDENTITY.role;
      // ALTER ROLE is cluster-wide even on a disposable database. Register restoration before mutation.
      yield* Effect.acquireRelease(
        isolatedAdmin.unsafe<{ setting: string }>(
          `select setting from pg_catalog.pg_db_role_setting as settings
          join pg_catalog.pg_roles as role on role.oid = settings.setrole
          cross join lateral unnest(settings.setconfig) as setting
         where role.rolname = $1 and settings.setdatabase = 0 and setting like 'statement_timeout=%'`,
          [partyRole],
        ),
        (original) => {
          const setting = original[0]?.setting;
          const restore =
            setting === undefined
              ? `alter role ${partyRole} reset statement_timeout`
              : `alter role ${partyRole} set statement_timeout = '${setting.slice('statement_timeout='.length).replaceAll("'", "''")}'`;
          return isolatedAdmin.unsafe(restore).pipe(Effect.orDie);
        },
      );
      yield* isolatedAdmin.unsafe(`alter role ${partyRole} set statement_timeout = '1ms'`);
      yield* expectScriptSuccess(bootstrapScript, env);
      const settings = yield* isolatedAdmin.unsafe<{ setting: string }>(
        `select setting
         from pg_catalog.pg_db_role_setting as role_setting
         join pg_catalog.pg_roles as role on role.oid = role_setting.setrole
        cross join lateral unnest(role_setting.setconfig) as setting
        where role.rolname = $1
          and role_setting.setdatabase in (0, (select oid from pg_catalog.pg_database where datname = current_database()))
        order by setting`,
        [partyRole],
      );
      expect(settings.map(({ setting }) => setting)).toEqual(
        EffectArray.sort(['jit=off', ...BEARER_ASSERTION_ROLE_SETTINGS], Order.String),
      );
    }),
  );
});
