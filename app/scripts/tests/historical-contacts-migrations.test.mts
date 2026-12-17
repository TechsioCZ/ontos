import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { historicalContactsMigrationFolder } from '../../verticals/party-registry/tests/fixtures/historical-contacts-migrations.ts';
import { planEquivalentMigrations } from '../migration-equivalence.mts';

it.layer(NodeServices.layer)('historical Contacts replay', (suite) => {
  suite.effect('replays the reviewed fresh lineage once, preserving every selected SQL statement', () =>
    Effect.gen(function* reviewedContactsReplay() {
      const source = fileURLToPath(new URL('../../verticals/party-registry/drizzle-contacts/', import.meta.url));
      const original = yield* Effect.sync(() => readMigrationFiles({ migrationsFolder: source }));
      const planned = yield* planEquivalentMigrations('contacts', original, []);
      const folder = yield* historicalContactsMigrationFolder();
      const selected = yield* Effect.sync(() => readMigrationFiles({ migrationsFolder: folder }));
      expect(planned.lineage).toBe('main');
      expect(selected.map(({ name, sql }) => ({ name, sql }))).toEqual(
        planned.migrations.map(({ name, sql }) => ({ name, sql })),
      );
      expect(selected.map(({ name }) => name)).toEqual([
        '20260813194916_supreme_famine',
        '20260817102325_open_omega_red',
        '20260901102631_rename-crm-database-identity',
        '20260902144828_sticky_maverick',
        '20260905112323_furry_dormammu',
        '20261020063912_contacts-gateway-scope-rls',
        '20261027230000_contacts-migration-equivalence',
        '20261209174746_gateway-assertion-redemption-sweep',
        '20261209174747_commerce-search-convergence',
      ]);
      expect(selected.map(({ name }) => name)).not.toContain('20261024090301_contacts-gateway-scope-rls');
      const routineCreations = selected
        .flatMap(({ sql }) => sql)
        .filter((statement) =>
          /create\s+function\s+"contacts"\."prune_expired_gateway_assertion_redemptions"/iu.test(statement),
        );
      expect(routineCreations).toHaveLength(1);
    }),
  );
});
