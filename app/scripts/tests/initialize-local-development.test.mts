import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { sql as sqlStatement } from 'drizzle-orm';
import { ConfigProvider, Context, Effect, Exit, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';

import { installedModuleKeysOf } from '../../packages/core-runtime/src/install/installation-runtime.ts';
import { decodeAccessDeclarationOrThrow } from '../../packages/core-runtime/src/authorization/access-declaration.ts';
import type { AccessCatalogModule } from '../../packages/core-runtime/src/authorization/access-declaration.ts';
import { defineTenantModuleEntrypoint } from '../../packages/core-runtime/src/modules/module-entrypoint.ts';
import { makeModuleContractFixture } from '../../packages/core-runtime/src/testing/module-contract.ts';
import { makeTestDatabase } from '../../packages/core-runtime/tests/support/database.ts';
import { SPICEDB_TEST_CERTIFICATE } from '../../packages/core-runtime/tests/support/spicedb-test-certificate.ts';
import { AuthDatabase } from '../../apps/shell-super-app/api/auth/db/client.ts';
import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../database/identity-enrollment.ts';
import {
  AccessMembershipStore,
  makeAccessMembershipDrizzleStore,
} from '../../packages/core-runtime/src/access/intent/memberships.ts';
import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { DatabasePoolRegistryLive, DatabasePools } from '../../packages/core-runtime/src/db/database-client.ts';
import { stageScopeOf } from '../../packages/core-runtime/src/install/stage-context-bootstrap.ts';
import { accessMemberships } from '../../packages/core-runtime/src/db/schema.ts';
import { answerCoreTableStatements } from '../../packages/core-runtime/tests/support/core-table-postgres-script.ts';
import { serveScriptedPostgres } from '../../packages/core-runtime/tests/support/native-postgres-wire.ts';
import type { deriveOntosModuleDeploymentContract } from '../generate-ontos-module-contract.mts';
import {
  LOCAL_DEVELOPMENT_VERTICALS,
  LOCAL_DEVELOPMENT_CONTEXT,
  LocalDevelopmentInitializationError,
  classifyExactLocalRecord,
  classifyLocalModuleState,
  deriveActivatedModuleIds,
  makeLocalDevelopmentRuntime,
  moduleStateIdFor,
  parseLocalDevelopmentConfiguration,
  reconcileCoreContext,
} from '../initialize-local-development.mts';

const localEnvironment = {
  BETTER_AUTH_SECRET: 'a-local-secret-with-at-least-32-characters',
  BETTER_AUTH_URL: 'http://localhost:3020',
  DATABASE_ADMIN_URL: 'postgres://ontos_admin:admin@localhost:5432/ontos',
  DATABASE_URL: 'postgres://ontos_runtime:runtime@localhost:5432/ontos',
  SPICEDB_CA_CERT: SPICEDB_TEST_CERTIFICATE,
  SPICEDB_ENDPOINT: 'localhost:50051',
  SPICEDB_PRESHARED_KEY: 'local-spicedb-key',
  ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'development',
} as const;

const LOCAL_AUTH_USER_ID = 'local-auth-user';
const INVENTORY_MODULE_ID = 'inventory.core';
const LOCAL_MODULES_DIRECTORY_PREFIX = 'ontos-local-modules-';
const CUSTOMER_CONTEXT_VERTICAL_ID = 'commerce-customer-context';
const MARKET_CATALOG_VERTICAL_ID = 'commerce-market-catalog';
const PARTY_REGISTRY_VERTICAL_ID = 'party-registry';
const PARTY_REGISTRY_MODULE_ID = 'party.registry';
const PARTY_REGISTRY_MODULE_STATE_LABEL = 'Party Registry module state';
const CATALOG_MODULE_ID = 'commerce.catalog';
const TOPOLOGY_DIRECTORY = 'topology';
const TOPOLOGY_PATH = 'topology/reference-topology.json';
const topology = JSON.stringify({
  verticals: [
    { id: PARTY_REGISTRY_VERTICAL_ID },
    { id: MARKET_CATALOG_VERTICAL_ID },
    { id: CUSTOMER_CONTEXT_VERTICAL_ID },
    { id: 'inventory' },
  ],
});

const moduleContract = (moduleId: string): Effect.Success<ReturnType<typeof deriveOntosModuleDeploymentContract>> =>
  makeModuleContractFixture({
    appId: 'test-module',
    buildMarker: 'test-build',
    moduleId,
  });

it.effect('accepts only a development configuration with local service endpoints', () =>
  Effect.gen(function* testEffect1() {
    const configuration = yield* parseLocalDevelopmentConfiguration(localEnvironment);
    expect(configuration.email).toBe(LOCAL_DEVELOPMENT_CONTEXT.email);
    expect(configuration).toMatchObject({
      databases: {
        admin: { connectionString: localEnvironment.DATABASE_ADMIN_URL, expectedRole: 'ontos_admin' },
        runtime: { connectionString: localEnvironment.DATABASE_URL, expectedRole: 'ontos_runtime' },
      },
    });

    yield* Effect.all(
      [
        { ...localEnvironment, ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage' },
        {
          ...localEnvironment,
          DATABASE_ADMIN_URL: 'postgres://ontos_admin:admin@database.example.com:5432/ontos',
        },
        {
          ...localEnvironment,
          SPICEDB_ENDPOINT: 'spicedb.example.com:50051',
        },
        { ...localEnvironment, SPICEDB_CA_CERT: '' },
      ].map((environment) =>
        Effect.gen(function* testEffect2() {
          expect(
            Schema.is(LocalDevelopmentInitializationError)(
              yield* Effect.flip(parseLocalDevelopmentConfiguration(environment)),
            ),
          ).toBe(true);
        }),
      ),
    );
  }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom))((suite) => {
  suite.effect('the initializer composition uses only the runtime login for Auth, Core and scoped access', () =>
    Effect.gen(function* verifyInitializerIdentities() {
      const scopedRoles: string[] = [];
      let membershipReads = 0;
      // Exercise the real shared pool and its native transaction lifecycle. Only the server answers are scripted.
      const answer = answerCoreTableStatements([accessMemberships], {
        insert: () => {
          throw new Error('The initializer identity check must not insert');
        },
        nativeRows: () => [],
        selectRows: () => {
          membershipReads += 1;
          return [];
        },
        updateRows: () => Effect.die('The initializer identity check must not update'),
      });
      const port = yield* serveScriptedPostgres((statement) => {
        if (statement.sql.includes("set_config('ontos.tenant_id'")) {
          scopedRoles.push(statement.session.user);
        }
        return answer(statement);
      });
      const environment = {
        ...localEnvironment,
        DATABASE_ADMIN_URL: localEnvironment.DATABASE_ADMIN_URL.replace('localhost:5432', `127.0.0.1:${port}`),
        DATABASE_URL: localEnvironment.DATABASE_URL.replace('localhost:5432', `127.0.0.1:${port}`),
      };
      const configuration = yield* parseLocalDevelopmentConfiguration(environment);
      const registry = Context.get(
        yield* Layer.build(DatabasePoolRegistryLive.pipe(Layer.provide(Reactivity.layer))),
        DatabasePools,
      );
      const context = yield* Layer.build(makeLocalDevelopmentRuntime(configuration)).pipe(
        Effect.provideService(DatabasePools, {
          acquire: (pool) => {
            expect(Redacted.value(pool.url ?? Redacted.make(''))).toBe(environment.DATABASE_URL);
            return registry.acquire(pool);
          },
          occupancy: registry.occupancy,
        }),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.orElse(
            ConfigProvider.fromEnvRecord({ ONTOS_DATABASE_POOL_SHARED: 'true' }),
            yield* ConfigProvider.ConfigProvider,
          ),
        ),
      );
      const sessionRole = sqlStatement`select session_user::text as role`;
      expect(yield* Context.get(context, AuthDatabase).executor.execute(sessionRole, 'objects')).toEqual([
        { role: 'ontos_runtime' },
      ]);
      expect(yield* Context.get(context, CoreDatabase).executor.execute(sessionRole, 'objects')).toEqual([
        { role: 'ontos_runtime' },
      ]);
      const scope = yield* stageScopeOf(LOCAL_DEVELOPMENT_CONTEXT);
      expect(yield* Context.get(context, AccessMembershipStore).loadTenantMemberships(scope)).toEqual([]);
      expect(scopedRoles).toEqual(['ontos_runtime']);
      expect(membershipReads).toBe(1);
    }),
  );
});

it.effect('an administrative connection still cannot install tenant access scope', () =>
  Effect.gen(function* refuseAdministrativeScope() {
    let membershipReads = 0;
    let rolledBack = false;
    const executor = yield* makeTestDatabase(
      (statement) =>
        Effect.sync(() => {
          if (statement.includes('from "core"."access_memberships"')) {
            membershipReads += 1;
          }
          if (statement === 'ROLLBACK') {
            rolledBack = true;
          }
          return [];
        }),
      { currentRole: 'ontos_admin' },
    );
    const memberships = makeAccessMembershipDrizzleStore({ enrollment: APP_DATABASE_IDENTITY_ENROLLMENT, executor });
    const scope = yield* stageScopeOf(LOCAL_DEVELOPMENT_CONTEXT);
    const error = yield* memberships.loadTenantMemberships(scope).pipe(Effect.flip);
    expect(error.code).toBe('access_intent_unavailable');
    expect(membershipReads).toBe(0);
    expect(rolledBack).toBe(true);
  }),
);

it.effect('refuses mismatched databases and runtime identity overrides before opening either pool', () =>
  Effect.gen(function* rejectInvalidDatabasePairs() {
    for (const databaseUrl of [
      localEnvironment.DATABASE_ADMIN_URL,
      'postgres://party_registry_worker:runtime@localhost:5432/ontos',
      'postgres://ontos_runtime:runtime@localhost:5433/ontos',
      'postgres://ontos_runtime:runtime@localhost:5432/another_database',
      'postgres://ontos_runtime:runtime@localhost:5432/ontos?user=ontos_admin',
      'postgres://ontos_runtime:runtime@localhost:5432/ontos?host=remote.example.com',
    ]) {
      const error = yield* parseLocalDevelopmentConfiguration({
        ...localEnvironment,
        DATABASE_URL: databaseUrl,
      }).pipe(Effect.flip);
      expect(error.code).toBe('local_configuration_invalid');
    }
    const adminOverride = yield* parseLocalDevelopmentConfiguration({
      ...localEnvironment,
      DATABASE_ADMIN_URL: `${localEnvironment.DATABASE_ADMIN_URL}?host=remote.example.com`,
    }).pipe(Effect.flip);
    expect(adminOverride.code).toBe('local_configuration_invalid');
  }),
);

it.effect('exact reconciliation is idempotent and contradictory records fail in the typed channel', () =>
  Effect.gen(function* testEffect3() {
    const expected = {
      name: 'OntOS Local Development',
      status: 'active',
    } as const;
    expect(yield* classifyExactLocalRecord('tenant', undefined, expected)).toBe('create');
    expect(yield* classifyExactLocalRecord('tenant', expected, expected)).toBe('existing');
    const conflict = yield* classifyExactLocalRecord('tenant', { ...expected, status: 'suspended' }, expected).pipe(
      Effect.flip,
    );
    expect(conflict.code).toBe('local_conflict');
  }),
);

it.effect('module-state reconciliation preserves migrated IDs and rejects identity collisions', () =>
  Effect.gen(function* testEffect4() {
    const expected = {
      moduleKey: PARTY_REGISTRY_MODULE_ID,
      state: 'active',
      tenantId: LOCAL_DEVELOPMENT_CONTEXT.tenantId,
      tenantModuleStateId: moduleStateIdFor(PARTY_REGISTRY_MODULE_ID),
    } as const;
    expect(yield* classifyLocalModuleState(PARTY_REGISTRY_MODULE_STATE_LABEL, undefined, expected)).toBe('create');
    expect(
      yield* classifyLocalModuleState(
        PARTY_REGISTRY_MODULE_STATE_LABEL,
        {
          ...expected,
          tenantModuleStateId: '7f000000-0000-4000-8000-000000000001',
        },
        expected,
      ),
    ).toBe('existing');
    expect(
      Schema.is(LocalDevelopmentInitializationError)(
        yield* Effect.flip(
          classifyLocalModuleState(
            PARTY_REGISTRY_MODULE_STATE_LABEL,
            {
              ...expected,
              moduleKey: INVENTORY_MODULE_ID,
              tenantModuleStateId: expected.tenantModuleStateId,
            },
            expected,
          ),
        ),
      ),
    ).toBe(true);
  }),
);

const deriveVerticalCoreContract = ({ vertical }: { readonly vertical: string }) =>
  Effect.succeed(moduleContract(`${vertical}.core`));

it.layer(NodeServices.layer)((suite) => {
  suite.effect('derives the fixed local commerce launch modules through generated owner contracts', () =>
    Effect.gen(function* testEffect5() {
      const root = yield* Effect.tryPromise(() => mkdtemp(path.join(os.tmpdir(), LOCAL_MODULES_DIRECTORY_PREFIX)));
      yield* Effect.tryPromise(() => mkdir(path.join(root, TOPOLOGY_DIRECTORY), { recursive: true }));
      yield* Effect.tryPromise(() => writeFile(path.join(root, TOPOLOGY_PATH), topology, 'utf-8'));
      expect(yield* deriveActivatedModuleIds(root, deriveVerticalCoreContract)).toEqual([
        'commerce-customer-context.core',
        'commerce-market-catalog.core',
        'party-registry.core',
      ]);
      expect(LOCAL_DEVELOPMENT_VERTICALS).toEqual([
        PARTY_REGISTRY_VERTICAL_ID,
        MARKET_CATALOG_VERTICAL_ID,
        CUSTOMER_CONTEXT_VERTICAL_ID,
      ]);
    }),
  );
});

const deriveDuplicateContract = () => Effect.succeed(moduleContract('duplicate.core'));

it.layer(NodeServices.layer)((suite) => {
  suite.effect('rejects duplicate module IDs derived from different verticals', () =>
    Effect.gen(function* testEffect6() {
      const root = yield* Effect.tryPromise(() => mkdtemp(path.join(os.tmpdir(), LOCAL_MODULES_DIRECTORY_PREFIX)));
      yield* Effect.tryPromise(() => mkdir(path.join(root, TOPOLOGY_DIRECTORY), { recursive: true }));
      yield* Effect.tryPromise(() => writeFile(path.join(root, TOPOLOGY_PATH), topology, 'utf-8'));
      expect(
        Schema.is(LocalDevelopmentInitializationError)(
          yield* Effect.flip(deriveActivatedModuleIds(root, deriveDuplicateContract, ['party-registry', 'inventory'])),
        ),
      ).toBe(true);
    }),
  );
});

const accessModuleOf = (moduleId: string, entrypointKey: string): AccessCatalogModule => {
  const entrypoint = defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey,
    moduleKey: moduleId,
    role: 'api',
  });
  return {
    descriptors: [
      {
        accessDeclaration: decodeAccessDeclarationOrThrow(
          {
            key: entrypointKey,
            kind: 'read',
            modes: ['run'],
            placement: { group: 'local', level: 'basic' },
            risk: 'routine',
            selectors: [],
          },
          entrypoint,
        ),
        entrypoint,
      },
    ],
    moduleId,
  };
};

it.effect('generates stable module state IDs and installs the activated modules plus Core', () =>
  Effect.sync(() => {
    expect(moduleStateIdFor(PARTY_REGISTRY_MODULE_ID)).toBe(moduleStateIdFor(PARTY_REGISTRY_MODULE_ID));
    expect(moduleStateIdFor(PARTY_REGISTRY_MODULE_ID)).not.toBe(moduleStateIdFor(INVENTORY_MODULE_ID));
    const modules = [
      accessModuleOf(PARTY_REGISTRY_MODULE_ID, 'party.registry.party.read'),
      accessModuleOf('core.shell', 'core.shell.composition.read'),
      accessModuleOf(CATALOG_MODULE_ID, 'commerce.catalog.product.read'),
    ];
    // The local principal works with Parties, so that vertical is installed beside Core's own modules.
    expect(installedModuleKeysOf([PARTY_REGISTRY_MODULE_ID], modules)).toEqual(['core.shell', 'party.registry']);
    // A vertical the local development does not activate stays out: its capabilities never decide here.
    expect(installedModuleKeysOf([PARTY_REGISTRY_MODULE_ID], modules)).not.toContain(CATALOG_MODULE_ID);
  }),
);

it.effect('a late module conflict rolls back Core bootstrap and retains its typed reason', () =>
  Effect.gen(function* testEffect8() {
    let tenantCreated = false;
    let committed = false;
    let rolledBack = false;
    const database = yield* makeTestDatabase((sql) =>
      Effect.sync(() => {
        if (sql === 'ROLLBACK') {
          rolledBack = true;
        }
        if (sql.startsWith('insert into "core"."tenants"')) {
          tenantCreated = true;
        }
        if (sql === 'COMMIT') {
          committed = true;
        }
        return sql.includes('from "core"."tenant_module_states"') ? [{}, {}] : [];
      }),
    );

    const conflict = yield* reconcileCoreContext(database, LOCAL_AUTH_USER_ID, [PARTY_REGISTRY_MODULE_ID]).pipe(
      Effect.flip,
    );

    expect(tenantCreated).toBe(true);
    expect(committed).toBe(false);
    expect(rolledBack).toBe(true);
    expect(conflict.code).toBe('local_conflict');
  }),
);

it.effect('native commit failure becomes a typed bootstrap error', () =>
  Effect.gen(function* testEffect9() {
    const database = yield* makeTestDatabase((sql) =>
      sql === 'COMMIT'
        ? Effect.fail(
            new SqlError({
              reason: new ConnectionError({
                cause: new Error('connection closed'),
              }),
            }),
          )
        : Effect.succeed([]),
    );

    const error = yield* reconcileCoreContext(database, LOCAL_AUTH_USER_ID, []).pipe(Effect.flip);
    expect(error.code).toBe('local_persistence_failed');
  }),
);

it.effect('bootstrap preserves unrelated defects after native rollback', () =>
  Effect.gen(function* testEffect10() {
    const defect = new Error('unexpected query defect');
    let rolledBack = false;
    const database = yield* makeTestDatabase((sql) =>
      Effect.suspend(() => {
        if (sql === 'ROLLBACK') {
          rolledBack = true;
        }
        return sql.startsWith('select ') ? Effect.die(defect) : Effect.succeed([]);
      }),
    );

    const exit = yield* reconcileCoreContext(database, LOCAL_AUTH_USER_ID, []).pipe(Effect.exit);
    expect(exit).toEqual(Exit.die(defect));
    expect(rolledBack).toBe(true);
  }),
);
