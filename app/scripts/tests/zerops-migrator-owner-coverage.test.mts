import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';

import { loadApplicationMigrationInventory } from '../application-migration-inventory.mts';
import { resolveApplicationVerificationSelection } from '../verify-application-db-schema.mts';
import { collectToolingProcess } from './tooling-process-fixture.mts';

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
  'delivery',
  'symmy-integration',
  'communications',
  'content',
  'channel-publication',
];

it.layer(NodeServices.layer)((suite) => {
  suite.effect('the primary migration inventory includes each required application owner', () =>
    Effect.gen(function* primaryOwners() {
      const inventory = yield* loadApplicationMigrationInventory();
      const directories = inventory.filter(({ database }) => database === 'primary').map(({ directory }) => directory);
      expect(directories).toEqual(expect.arrayContaining(requiredOwners.map((owner) => `verticals/${owner}`)));
    }),
  );

  suite.effect('the full release verifier checks the configured portal through its own gateway exactly once', () =>
    Effect.gen(function* configuredPortal() {
      const inventory = yield* loadApplicationMigrationInventory();
      const selected = yield* resolveApplicationVerificationSelection({
        inventory,
        ownersOption: Option.none(),
        requirements: {
          mode: 'all',
          owners: [{ migrate: true, ownerId: 'commerce-customer-context-portal-auth', verify: true }],
        },
      });
      expect(
        selected.streams.filter((owner) => owner.database === 'portal-auth').flatMap((owner) => owner.verifierPaths),
      ).toEqual(['verticals/commerce-customer-context/scripts/verify-portal-auth-db-schema.mts']);
    }),
  );

  suite.effect('the migrator exits unsuccessfully without database configuration', () =>
    Effect.gen(function* migratorWithoutDatabase() {
      // No database configuration: the services still build, the first boot stage runs and its failure is reported.
      const result = yield* collectToolingProcess(
        ChildProcess.make(process.execPath, [fileURLToPath(new URL('../run-zerops-migrator.mjs', import.meta.url))], {
          env: { MIGRATOR_ONCE: 'true' },
          extendEnv: false,
        }),
      );
      expect(result.status).toBe(1);
    }),
  );
});
