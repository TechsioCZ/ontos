import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';

import { loadApplicationMigrationInventory } from '../application-migration-inventory.mts';
import { collectToolingProcess } from './tooling-process-fixture.mts';

const migratorUrl = new URL('../run-zerops-migrator.mjs', import.meta.url);
const migrator = readFileSync(migratorUrl, 'utf-8');
/** The app container's runtime tree, which the Zerops build packs into its release archive. */
const appRuntimePaths = readFileSync(new URL('../zerops/app-runtime-paths.txt', import.meta.url), 'utf-8').split('\n');

const requiredOwners = [
  'availability',
  'price-group-catalog',
  'assortment',
  'commerce-market-catalog',
  'pricing',
  'privacy',
  'projects',
  'storefront-registry',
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
  'payment',
  'promotion',
  'symmy-integration',
  'communications',
  'content',
  'channel-publication',
];

it.effect('the primary migration inventory includes each required application owner', () =>
  Effect.gen(function* primaryOwners() {
    const inventory = yield* loadApplicationMigrationInventory();
    const directories = inventory.filter(({ database }) => database === 'primary').map(({ directory }) => directory);
    expect(directories).toEqual(expect.arrayContaining(requiredOwners.map((owner) => `verticals/${owner}`)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

for (const owner of requiredOwners) {
  it(`D1 migrates and packages ${owner} before claiming database readiness`, () => {
    const migration = migrator.indexOf(`yield* migrate('verticals/${owner}', 'drizzle.config.ts');`);
    expect(migration).toBeGreaterThan(-1);
    // Every owner migration belongs to the migration phase, which the verification phase follows.
    expect(migration).toBeGreaterThan(migrator.indexOf('const ownerMigrations = Effect.gen('));
    expect(migration).toBeLessThan(migrator.indexOf('const migrations = Effect.gen('));
    // The application container runs the migrator from the whole workspace, so every owner ships with it.
    for (const runtime of [
      'app/node_modules',
      'app/apps',
      'app/verticals',
      'app/packages',
      'app/scripts',
      'app/database',
      'app/topology',
    ]) {
      expect(appRuntimePaths).toContain(runtime);
    }
  });
}

it.effect('the stage migrator runs every reviewed primary stream before schema verification', () =>
  Effect.gen(function* everyPrimaryStream() {
    const inventory = yield* loadApplicationMigrationInventory();
    for (const stream of inventory.filter(({ database }) => database === 'primary')) {
      if (stream.ownerId === 'core-runtime') {
        expect(migrator).toContain("yield* migrateConvergentOwner('core');");
      } else if (stream.ownerId === 'party-registry' || stream.ownerId === 'party-registry-contacts') {
        expect(migrator).toContain("yield* migrateConvergentOwner('party');");
      } else {
        expect(migrator).toContain(`yield* migrate('${stream.directory}', '${stream.configFile}');`);
      }
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it('the migrator verifies every owner schema after every migration, and only then checks the access publication', () => {
  expect(migrator).toContain('yield* Effect.andThen(migrations, verificationAndReleaseCheck)');
  const phase = migrator.slice(migrator.indexOf('const verificationAndReleaseCheck = Effect.gen('));
  const verification = phase.indexOf("yield* runAppScript('scripts/verify-application-db-schema.mts', [");
  const staffSearch = phase.indexOf("yield* runAppScript('scripts/release-staff-search.mts', ['--release'])");
  const check = phase.indexOf('return yield* checkAccessCatalogPublication;');
  expect(verification).toBeGreaterThan(-1);
  expect(staffSearch).toBeGreaterThan(verification);
  expect(check).toBeGreaterThan(staffSearch);
  // Serial: nothing runs the publication check beside the schema check, and no partial verification exists.
  expect(phase.slice(0, check)).not.toContain('Effect.all(');
  expect(migrator).not.toContain('--part');
  expect(migrator.split('checkAccessCatalogPublication').length).toBe(3);
  // The migrator only checks the publication (#2249); it never activates a release itself.
  expect(migrator).not.toContain('activate-access-catalog-release');
});

it('the migrator asks the pending-migration planner before every native owner migration', () => {
  const migrate = migrator.slice(migrator.indexOf('const migrate = '), migrator.indexOf('const closeServer = '));
  const decided = migrate.indexOf('.decide(relativeDirectory, config)');
  const skipped = migrate.indexOf('if (decision.nothingToApply)');
  const fenced = migrate.indexOf('yield* migrateNativeOwner(');
  expect(migrate).not.toContain("'drizzle-kit'");
  expect(decided).toBeGreaterThan(-1);
  expect(skipped).toBeGreaterThan(decided);
  expect(fenced).toBeGreaterThan(skipped);
});

it.effect('the migrator builds its services and reports the first failed boot stage instead of exiting silently', () =>
  Effect.gen(function* migratorWithoutDatabase() {
    // No database configuration: the services still build, the first boot stage runs and its failure is reported.
    const result = yield* collectToolingProcess(
      ChildProcess.make(process.execPath, [fileURLToPath(migratorUrl)], {
        env: { MIGRATOR_ONCE: 'true', ONTOS_MIGRATION_ATTEMPT: 'a'.repeat(32) },
        extendEnv: false,
      }),
    );
    expect(result.status).toBe(1);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain('[boot-timing] stage=migrator.spicedb-database-bootstrap');
    expect(output).toContain('MigratorError');
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('verification refuses an inherited migration attempt before bootstrapping', () =>
  Effect.gen(function* verificationWithWriter() {
    const result = yield* collectToolingProcess(
      ChildProcess.make(process.execPath, [fileURLToPath(migratorUrl)], {
        env: { MIGRATOR_ONCE: 'true', MIGRATOR_VERIFY_ONLY: 'true', ONTOS_MIGRATION_ATTEMPT: 'a'.repeat(32) },
        extendEnv: false,
      }),
    );
    expect(result.status).toBe(1);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain('Verification refuses a migration writer attempt');
    expect(output).not.toContain('migrator.spicedb-database-bootstrap');
  }).pipe(Effect.provide(NodeServices.layer)),
);
