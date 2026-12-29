import { parse } from 'libpg-query';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Reactivity } from 'effect/reactivity';
import { Array as EffectArray, Config, ConfigProvider, Effect, Predicate, FileSystem, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { selectApplicationMigrationPlan } from '../application-migration-plan.mts';
import {
  applicationMigrationOwnerInventory,
  migrationRuntimeIdentityIds,
  pendingMigrationRuntimeIdentityIds,
  loadApplicationMigrationInventory,
  ApplicationMigrationInventoryError,
} from '../application-migration-inventory.mts';
import type { ApplicationMigrationPlan } from '../application-migration-plan.mts';
import type { ApplicationMigrationStream } from '../application-migration-inventory.mts';
import {
  assertMigrationVerificationOnly,
  assertNativeMigrationBounds,
  prepareApplicationMigrationPlan,
  readApplicationMigrationRequirements,
} from '../application-migration-runtime.mts';

import { PARTY_REGISTRY_WORKER_DATABASE_GRANTS } from '../../verticals/party-registry/src/db/database-grants.ts';

const coreOwner = 'core-runtime';
const commerceSearchOwner = 'commerce-search';
const workspacePackageSchema = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    scripts: Schema.Record(Schema.String, Schema.String),
  }),
);
const first = { hash: 'a'.repeat(64), name: '20260101000000_first' };
const second = { hash: 'b'.repeat(64), name: '20260102000000_second' };
const stream: ApplicationMigrationStream = {
  configFile: 'drizzle.config.ts',
  database: 'primary',
  directory: 'verticals/example',
  journalName: '__drizzle_migrations_example',
  migrationDirectory: 'verticals/example/drizzle',
  migrations: [first, second],
  optional: false,
  ownerId: 'example',
  preparationScripts: [],
  prerequisites: [],
  runtimeIdentityIds: ['shared_runtime'],
  schemas: ['example'],
  verifierPaths: ['verticals/example/scripts/verify-db-schema.mts'],
};
const plan: ApplicationMigrationPlan = {
  initializationOwners: ['example'],
  mode: 'selected',
  owners: [
    {
      before: {
        catalogFingerprint: 'c'.repeat(64),
        entries: [],
        journalExists: false,
        journalName: stream.journalName,
        ownerId: stream.ownerId,
        schemaEvidence: 'absent',
        schemasPresent: [],
      },
      migrate: true,
      ownerId: stream.ownerId,
      pendingMigrations: [first],
      throughMigration: first.name,
      verification: 'pending',
      verify: true,
    },
  ],
  schemaVersion: 1,
};
const readRequirementsDocument = (document: Schema.Json) =>
  readApplicationMigrationRequirements('reviewed-requirements.json').pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({ readFileString: () => Effect.succeed(JSON.stringify(document)) }),
    ),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
  );

it.effect('preserves exact bounded and none requirements from both supported document shapes', () =>
  Effect.gen(function* preservesRequirementsDocuments() {
    for (const requirements of [
      { mode: 'none', owners: [] },
      {
        mode: 'selected',
        owners: [{ migrate: true, ownerId: 'example', throughMigration: first.name, verify: true }],
      },
    ]) {
      expect(yield* readRequirementsDocument(requirements)).toEqual(requirements);
      expect(yield* readRequirementsDocument({ migrationRequirements: requirements, modules: [] })).toEqual(
        requirements,
      );
    }
  }),
);

it.effect('rejects ambiguous or misspelled migration instructions before configuration or native execution', () =>
  Effect.gen(function* rejectsUnknownRequirementsFields() {
    const boundedTypo = {
      mode: 'selected',
      owners: [{ migrate: true, ownerId: 'example', throughMigraton: first.name, verify: true }],
    };
    const documents: readonly Schema.Json[] = [
      { mode: 'none', modules: [], owners: [] },
      boundedTypo,
      { migrationRequirement: { mode: 'none', owners: [] }, modules: [] },
      { migrationRequirements: boundedTypo, modules: [] },
    ];
    for (const document of documents) {
      const failure = yield* readRequirementsDocument(document).pipe(Effect.flip);
      expect(Predicate.isTagged(failure, 'ApplicationMigrationRuntimeError')).toBe(true);
    }
  }),
);

it.layer(NodeServices.layer)((suite) => {
  suite.effect('runs every required primary owner through the real workspace migration command', () =>
    Effect.gen(function* actualMigrationCommandCoverage() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs
        .readFileString(fileURLToPath(new URL('../../package.json', import.meta.url)))
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(workspacePackageSchema)));
      const inventory = yield* loadApplicationMigrationInventory();
      const commands = root.scripts['db:migrate']?.split(' && ') ?? [];
      for (const owner of inventory.filter(({ database, optional }) => database === 'primary' && !optional)) {
        const ownerPackage = yield* fs
          .readFileString(fileURLToPath(new URL(`../../${owner.directory}/package.json`, import.meta.url)))
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(workspacePackageSchema)));
        expect(ownerPackage.scripts['db:migrate'], ownerPackage.name).toBeDefined();
        expect(commands, ownerPackage.name).toContain(`pnpm --filter ${ownerPackage.name} db:migrate`);
      }
    }),
  );
});

it.effect('rejects a native whole-folder migration beyond the reviewed bound before execution', () =>
  Effect.gen(function* rejectsBound() {
    const failure = yield* assertNativeMigrationBounds(plan, [stream]).pipe(Effect.flip);
    expect(failure.reason).toBe('Native whole-owner migration would exceed the reviewed target for example');
    expect(Predicate.isTagged(failure, 'ApplicationMigrationRuntimeError')).toBe(true);
  }),
);
it.effect('allows native latest-head pending SQL and performs no migration for an already-complete bound', () =>
  Effect.gen(function* acceptsNativeModes() {
    const [owner] = plan.owners;
    if (owner === undefined) {
      return yield* Effect.die('Missing fixture migration owner');
    }
    yield* assertNativeMigrationBounds(
      { ...plan, owners: [{ ...owner, pendingMigrations: [first, second], throughMigration: second.name }] },
      [stream],
    );
    return yield* assertNativeMigrationBounds({ ...plan, owners: [{ ...owner, pendingMigrations: [] }] }, [stream]);
  }),
);
it.layer(NodeServices.layer)((suite) => {
  suite.effect('prepares none without any database credentials or optional owner configuration', () =>
    Effect.gen(function* noneNeedsNoConfiguration() {
      const result = yield* prepareApplicationMigrationPlan({ mode: 'none', owners: [] }).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      );
      expect(result).toEqual({
        nativeTargets: [],
        plan: { initializationOwners: [], mode: 'none', owners: [], schemaVersion: 1 },
        streams: [],
      });
    }),
  );
});

it.effect('only pending migrations bootstrap roles named by executable PostgreSQL clauses', () =>
  Effect.gen(function* nativeRoleBootstrap() {
    const ids = yield* migrationRuntimeIdentityIds(
      [
        'CREATE TABLE "audit TO !" (id integer)',
        'GRANT SELECT ON TABLE "audit TO !" TO party_registry_worker;',
        'ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO party_registry_runtime;',
        'GRANT shell_gateway_issuer TO analyst;',
      ],
      first.name,
    );
    const withRequirement = {
      ...stream,
      migrationRuntimeIdentityRequirements: [{ identityIds: ids, migrationName: first.name }],
    };
    expect(pendingMigrationRuntimeIdentityIds(withRequirement, [first])).toEqual([
      'shared_runtime',
      'shell_gateway_issuer',
      'party_registry_request',
      'party_registry_worker',
    ]);
    expect(pendingMigrationRuntimeIdentityIds(withRequirement, [second])).toEqual(['shared_runtime']);
    const failure = yield* migrationRuntimeIdentityIds(['GRANT SELECT ON'], first.name).pipe(Effect.flip);
    expect(failure.reason).toContain(first.name);
    expect(Schema.is(ApplicationMigrationInventoryError)(failure)).toBe(true);
  }),
);

it.effect('ignores empty and comment-only fragments including a trailing Drizzle breakpoint', () =>
  Effect.gen(function* emptyBreakpointFragments() {
    const sql = [' \n', '-- comment\n/* outer /* nested */ end */', 'GRANT analyst TO party_registry_worker;', ''];
    expect(yield* migrationRuntimeIdentityIds(sql, first.name)).toEqual(['party_registry_worker']);
    const failure = yield* migrationRuntimeIdentityIds([...sql.slice(0, 3), '/* unclosed'], first.name).pipe(
      Effect.flip,
    );
    expect(failure.reason).toContain('(fragment 4)');
    expect(Schema.is(ApplicationMigrationInventoryError)(failure)).toBe(true);
  }),
);

// Assert each clause independently: a valid GRANT must not conceal a missed OWNER or SET ROLE.
for (const [sql, expected] of [
  [
    'CREATE POLICY "p TO shell_gateway_issuer" ON t /* outer /* TO shell_gateway_issuer */ still a comment */ TO "party_registry_runtime", PUBLIC;',
    ['party_registry_request'],
  ],
  ['ALTER POLICY "p TO !" ON t TO party_registry_worker;', ['party_registry_worker']],
  [
    'SELECT $body$; GRANT SELECT ON t TO shell_gateway_issuer;$body$; -- GRANT SELECT ON t TO shell_gateway_issuer;',
    [],
  ],
  ['ALTER TABLE "OWNER TO shell_gateway_issuer" OWNER TO party_registry_worker;', ['party_registry_worker']],
  ['ALTER SCHEMA test OWNER TO "party_registry_runtime";', ['party_registry_request']],
  ['GRANT another_role TO party_registry_worker;', ['party_registry_worker']],
  [
    'ALTER DEFAULT PRIVILEGES FOR ROLE party_registry_worker IN SCHEMA shell_gateway_issuer GRANT SELECT ON TABLES TO party_registry_runtime;',
    ['party_registry_request', 'party_registry_worker'],
  ],
  [
    'GRANT party_registry_worker TO party_registry_runtime GRANTED BY shell_gateway_issuer;',
    ['shell_gateway_issuer', 'party_registry_request', 'party_registry_worker'],
  ],
  ['SET LOCAL ROLE party_registry_worker;', ['party_registry_worker']],
  ['ALTER POLICY p ON t RENAME TO shell_gateway_issuer;', []],
  ['REVOKE SELECT ON t FROM party_registry_worker;', []],
  ['SELECT 1; GRANT SELECT ON t TO party_registry_worker;', ['party_registry_worker']],
] as const) {
  it.effect(`inventories role operands of ${sql}`, () =>
    Effect.gen(function* nativeRoleOperands() {
      expect(yield* migrationRuntimeIdentityIds([sql], first.name)).toEqual(expected);
    }),
  );
}

it.effect('refuses a changed pending plan on verification-only execution', () =>
  Effect.gen(function* rejectsVerificationWrites() {
    const failure = yield* assertMigrationVerificationOnly(plan).pipe(Effect.flip);
    expect(failure.reason).toBe('Verification-only execution refuses pending migration or bootstrap work');
    expect(Predicate.isTagged(failure, 'ApplicationMigrationRuntimeError')).toBe(true);
  }),
);
it.effect('keeps behind-target verifier-only work pending verification without requesting future SQL', () =>
  Effect.gen(function* verifyRetainedOwner() {
    const [owner] = plan.owners;
    if (owner === undefined) {
      return yield* Effect.die('Missing fixture migration owner');
    }
    const observed = {
      ...owner.before,
      entries: [first],
      journalExists: true,
      schemaEvidence: 'observed-journal' as const,
      schemasPresent: ['example'],
    };
    const selected = yield* selectApplicationMigrationPlan(
      { mode: 'selected', owners: [{ migrate: false, ownerId: 'example', verify: true }] },
      applicationMigrationOwnerInventory([stream]),
      [observed],
    );
    expect(selected.owners[0]?.pendingMigrations).toEqual([]);
    expect(selected.owners[0]?.verification).toBe('pending');
    expect(selected.owners[0]?.before.schemaEvidence).toBe('observed-journal');
    yield* assertMigrationVerificationOnly(selected);
    return yield* assertNativeMigrationBounds(selected, [stream]);
  }),
);

it('does not initialize credentials for role-dependent migrations already journaled', () => {
  const withRoleRequirement = {
    ...stream,
    migrationRuntimeIdentityRequirements: [
      { identityIds: ['party_registry_request', 'party_registry_worker'], migrationName: first.name },
    ],
  };
  expect(pendingMigrationRuntimeIdentityIds(withRoleRequirement, [second])).toEqual(['shared_runtime']);
  expect(pendingMigrationRuntimeIdentityIds(withRoleRequirement, [])).toEqual([]);
  expect(pendingMigrationRuntimeIdentityIds(withRoleRequirement, [first, second])).toEqual([
    'shared_runtime',
    'party_registry_request',
    'party_registry_worker',
  ]);
});

const savedReplyWorkerGrantCase = Effect.gen(function* savedReplyWorkerGrant() {
  const fs = yield* FileSystem.FileSystem;
  const sql = yield* fs.readFileString(
    new URL('../../packages/core-runtime/drizzle/20261118203150_action-committed-reply/migration.sql', import.meta.url)
      .pathname,
  );
  const { stmts } = yield* Effect.promise(() => parse(sql));
  const changes = (stmts ?? []).flatMap(({ stmt }, index) => {
    if (!stmt || !('GrantStmt' in stmt)) {
      return [];
    }
    const grant = stmt.GrantStmt;
    if (
      grant.objects?.some(
        (node) =>
          'RangeVar' in node && node.RangeVar.schemaname === 'core' && node.RangeVar.relname === 'action_invocations',
      ) !== true ||
      grant.grantees?.some((node) => 'RoleSpec' in node && node.RoleSpec.rolename === 'party_registry_worker') !== true
    ) {
      return [];
    }
    return (grant.privileges ?? []).flatMap((node) =>
      'AccessPriv' in node && node.AccessPriv.priv_name === 'select'
        ? [
            {
              columns: (node.AccessPriv.cols ?? []).map((column) =>
                'String' in column ? column.String.sval : undefined,
              ),
              grant: grant.is_grant === true,
              index,
            },
          ]
        : [],
    );
  });
  const added = (stmts ?? []).findIndex(
    ({ stmt }) =>
      stmt !== undefined &&
      'AlterTableStmt' in stmt &&
      stmt.AlterTableStmt.relation?.relname === 'action_invocations' &&
      stmt.AlterTableStmt.cmds?.some((node) => {
        if (!('AlterTableCmd' in node)) {
          return false;
        }
        const definition = node.AlterTableCmd.def;
        return (
          definition !== undefined &&
          'ColumnDef' in definition &&
          definition.ColumnDef.colname === 'committed_reply_json'
        );
      }) === true,
  );
  expect(added).toBeGreaterThanOrEqual(0);
  expect(changes).toHaveLength(2);
  expect(changes[0]?.index).toBeGreaterThan(added);
  expect(changes[0]).toMatchObject({ columns: [], grant: false });
  expect(changes[1]?.index).toBe((changes[0]?.index ?? -1) + 1);
  expect(changes[1]?.grant).toBe(true);
  const granted = changes[1]?.columns;
  const manifest = PARTY_REGISTRY_WORKER_DATABASE_GRANTS.tables.find(
    ({ table }) => table === 'core.action_invocations',
  );
  expect(granted).toEqual(manifest?.columns?.select);
  expect(granted).not.toContain('committed_reply_json');
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'reads the existing ordered independent journals and exact pending Core role prerequisites without owner configuration imports',
    () =>
      Effect.gen(function* actualSourceInventory() {
        const inventory = yield* loadApplicationMigrationInventory();
        expect(inventory.filter((owner) => !owner.optional).map((owner) => owner.ownerId)).toEqual([
          coreOwner,
          'shell-super-app',
          'party-registry-contacts',
          'party-registry',
          'payment-term-catalog',
          'availability',
          'price-group-catalog',
          'assortment',
          'commerce-customer-context',
          'commerce-market-catalog',
          'catalog',
          'inventory',
          'pricing',
          'privacy',
          'storefront-registry',
          'symmy-integration',
          'tax',
          'property-portfolio',
          'property-leasing',
          'legal-agreements',
          'work-tasks',
          'workforce',
          'tagging',
          'crm',
          'sales-pipeline',
          'merchandise',
          'facility-operations',
          'sales-insights',
          'finance-billing',
          'crm-activities',
          'projects',
          'commerce-cart',
          'commerce-order',
          'payment',
          'delivery',
          'promotion',
          'communications',
          'content',
          commerceSearchOwner,
          'channel-publication',
        ]);
        // Controller metadata is asserted at its actual source inventory, rather than its former inline location.
        expect(
          EffectArray.sort(
            [...new Set(inventory.filter(({ database }) => database === 'primary').flatMap(({ schemas }) => schemas))],
            Order.String,
          ),
        ).toEqual([
          'assortment',
          'auth',
          'availability',
          'catalog',
          'channel_publication',
          'commerce_cart',
          'commerce_customer_context',
          'commerce_market_catalog',
          'commerce_order',
          'commerce_search',
          'communications',
          'contacts',
          'content',
          'core',
          'crm_activities',
          'delivery',
          'demo_crm',
          'demo_email',
          'demo_merchandise',
          'demo_sales_insights',
          'demo_sales_pipeline',
          'demo_tagging',
          'demo_workforce',
          'facility_operations',
          'finance_billing',
          'inventory',
          'legal_agreements',
          'party',
          'payment',
          'payment_term_catalog',
          'price_group_catalog',
          'pricing',
          'privacy',
          'projects',
          'promotion',
          'property_leasing',
          'property_portfolio',
          'storefront_registry',
          'symmy_integration',
          'tax',
          'trust',
          'work_tasks',
        ]);
        for (const expected of [
          {
            journalName: '__drizzle_migrations_core',
            ownerId: coreOwner,
            runtimeIdentityIds: ['shared_runtime', 'shell_gateway_issuer', 'assortment_request', 'assortment_worker'],
            schemas: ['core', 'trust', 'demo_email'],
            verifierPaths: ['scripts/verify-core-db-schema.mts'],
          },
          {
            journalName: '__drizzle_migrations_assortment',
            ownerId: 'assortment',
            runtimeIdentityIds: ['shared_runtime', 'assortment_request', 'assortment_worker'],
            schemas: ['assortment'],
            verifierPaths: ['verticals/assortment/scripts/verify-db-schema.mts'],
          },
          {
            journalName: '__drizzle_migrations_catalog',
            ownerId: 'catalog',
            runtimeIdentityIds: ['shared_runtime'],
            schemas: ['catalog'],
            verifierPaths: ['verticals/catalog/scripts/verify-db-schema.mts'],
          },
          {
            journalName: '__drizzle_migrations_commerce_search',
            ownerId: commerceSearchOwner,
            runtimeIdentityIds: ['shared_runtime'],
            schemas: ['commerce_search'],
            verifierPaths: ['verticals/commerce-search/scripts/verify-db-schema.mts'],
          },
          {
            journalName: '__drizzle_migrations_inventory',
            ownerId: 'inventory',
            runtimeIdentityIds: ['shared_runtime'],
            schemas: ['inventory'],
            verifierPaths: ['verticals/inventory/scripts/verify-db-schema.mts'],
          },
          {
            journalName: '__drizzle_migrations_party',
            ownerId: 'party-registry',
            runtimeIdentityIds: ['shared_runtime', 'party_registry_request', 'party_registry_worker'],
            schemas: ['party'],
            verifierPaths: ['verticals/party-registry/scripts/verify-db-schema.mts'],
          },
          {
            journalName: '__drizzle_migrations_price_group_catalog',
            ownerId: 'price-group-catalog',
            runtimeIdentityIds: ['shared_runtime'],
            schemas: ['price_group_catalog'],
            verifierPaths: ['verticals/price-group-catalog/scripts/verify-db-schema.mts'],
          },
          {
            journalName: '__drizzle_migrations_pricing',
            ownerId: 'pricing',
            runtimeIdentityIds: ['shared_runtime'],
            schemas: ['pricing'],
            verifierPaths: ['verticals/pricing/scripts/verify-db-schema.mts'],
          },
          {
            journalName: '__drizzle_migrations_promotion',
            ownerId: 'promotion',
            runtimeIdentityIds: ['shared_runtime'],
            schemas: ['promotion'],
            verifierPaths: ['verticals/promotion/scripts/verify-db-schema.mts'],
          },
          {
            journalName: '__drizzle_migrations_storefront_registry',
            ownerId: 'storefront-registry',
            runtimeIdentityIds: ['shared_runtime'],
            schemas: ['storefront_registry'],
            verifierPaths: ['verticals/storefront-registry/scripts/verify-db-schema.mts'],
          },
          ...[
            ['workforce', 'demo_workforce'],
            ['tagging', 'demo_tagging'],
            ['crm', 'demo_crm'],
            ['sales-pipeline', 'demo_sales_pipeline'],
            ['merchandise', 'demo_merchandise'],
            ['sales-insights', 'demo_sales_insights'],
          ].map(([ownerId, schema]) => ({
            journalName: `__drizzle_migrations_${schema}`,
            ownerId,
            runtimeIdentityIds: ['shared_runtime'],
            schemas: [schema],
            verifierPaths: [`verticals/${ownerId}/scripts/verify-db-schema.mts`],
          })),
          {
            journalName: '__drizzle_migrations_symmy_integration',
            ownerId: 'symmy-integration',
            runtimeIdentityIds: ['shared_runtime'],
            schemas: ['symmy_integration'],
            verifierPaths: ['verticals/symmy-integration/scripts/verify-db-schema.mts'],
          },
        ]) {
          const matching = inventory.filter(({ ownerId }) => ownerId === expected.ownerId);
          expect(matching).toHaveLength(1);
          for (const { journalName, ownerId, runtimeIdentityIds, schemas, verifierPaths } of matching) {
            expect({ journalName, ownerId, runtimeIdentityIds, schemas, verifierPaths }).toEqual(expected);
          }
        }
        expect(inventory.find((owner) => owner.ownerId === 'commerce-customer-context-portal-auth')?.optional).toBe(
          true,
        );
        expect(
          inventory
            .find((owner) => owner.ownerId === coreOwner)
            ?.migrationRuntimeIdentityRequirements?.find(
              (requirement) => requirement.migrationName === '20261020063004_dedicated-identity-core-policies',
            )?.identityIds,
        ).toEqual(['shared_runtime', 'party_registry_request', 'party_registry_worker']);
        // The saved-reply column must not reach the worker through a table-wide SELECT an older bootstrap
        // granted: naming the worker makes the migrator refresh its manifest grants around this migration.
        expect(
          inventory
            .find((owner) => owner.ownerId === coreOwner)
            ?.migrationRuntimeIdentityRequirements?.find(
              (requirement) => requirement.migrationName === '20261118203150_action-committed-reply',
            )?.identityIds,
        ).toEqual(['party_registry_worker']);
        expect(inventory.find((owner) => owner.ownerId === 'promotion')?.prerequisites).toEqual([
          { migrate: true, ownerId: coreOwner, verify: true },
        ]);
        expect(
          inventory
            .filter((owner) =>
              owner.migrations.some((migration) => migration.name === '20261202184428_gateway_assertion_redemptions'),
            )
            .map((owner) => owner.ownerId),
        ).toEqual([commerceSearchOwner]);
        const coreStreams = inventory.filter((owner) => owner.ownerId === coreOwner);
        expect(coreStreams).toHaveLength(1);
        for (const core of coreStreams) {
          expect(core.runtimeIdentityIds).toEqual([
            'shared_runtime',
            'shell_gateway_issuer',
            'assortment_request',
            'assortment_worker',
          ]);
          expect(pendingMigrationRuntimeIdentityIds(core, core.migrations)).toEqual([
            'shared_runtime',
            'shell_gateway_issuer',
            'assortment_request',
            'assortment_worker',
            'party_registry_request',
            'party_registry_worker',
          ]);
          expect(pendingMigrationRuntimeIdentityIds(core, [])).toEqual([]);
        }
      }),
  );

  suite.effect(
    'replaces the worker table-wide Action invocation read with the manifest columns when the saved reply is added',
    () => savedReplyWorkerGrantCase,
  );

  suite.effect('refuses an unreviewed topology migration owner instead of guessing its schema or verifier', () =>
    Effect.gen(function* unreviewedMigrationOwner() {
      const fs = yield* FileSystem.FileSystem;
      // The CI shard provisions no OWNED_TEMP_DIR; that directory only narrows where this disposable
      // fixture lives, so an absent value falls back to the system temp root like the sibling tests.
      const owned = yield* Config.String('OWNED_TEMP_DIR').pipe(Config.withDefault(tmpdir()));
      const root = yield* fs.makeTempDirectoryScoped({ directory: owned });
      yield* fs.makeDirectory(`${root}/topology`, { recursive: true });
      yield* fs.makeDirectory(`${root}/verticals/unreviewed`, { recursive: true });
      yield* fs.writeFileString(
        `${root}/topology/reference-topology.json`,
        '{"verticals":[{"id":"unreviewed","path":"verticals/unreviewed"}]}',
      );
      yield* fs.writeFileString(`${root}/verticals/unreviewed/drizzle.config.ts`, '// must not be imported or guessed');
      const failure = yield* loadApplicationMigrationInventory(root).pipe(Effect.flip);
      expect(Schema.is(ApplicationMigrationInventoryError)(failure)).toBe(true);
    }),
  );
});
