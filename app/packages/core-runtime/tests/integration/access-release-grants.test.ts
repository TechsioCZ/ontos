import { NodeServices } from '@effect/platform-node';
import { Effect, Layer, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { findPostgresFailure } from '../../src/database/postgres-failure.ts';
import { makeTestPgClient } from '../support/database.ts';

/*
 * An access catalog release is global: it becomes the current release for every tenant, and the table
 * only forbids updating and deleting one. So the shared runtime role may read releases and never write
 * one; only the promotion step, over the administrative identity, publishes. The per-case databases of
 * the other suites carry blanket grants, so this suite reads the privileges of the migrated database
 * itself, the one `pnpm db:migrate` bootstrapped, and proves them by an attempted write as the role.
 */
const RELEASE_TABLES = ['access_catalog_snapshots', 'access_catalog_entries'] as const;
const PRIVILEGE = '42501';

const nativeServices = Layer.mergeAll(NodeServices.layer);

it.layer(nativeServices)('the runtime role reads access catalog releases and cannot publish one', (suite) => {
  suite.effect(
    'holds select only on the release tables and is refused an insert',
    Effect.fnUntraced(function* releaseGrants() {
      const connections = yield* loadDatabaseConnectionPair();
      const runtime = yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 1 });
      for (const table of RELEASE_TABLES) {
        const [granted] = yield* runtime
          .unsafe<{
            readonly deletes: boolean;
            readonly inserts: boolean;
            readonly selects: boolean;
            readonly updates: boolean;
          }>(
            `select has_table_privilege(current_user, 'core.${table}', 'SELECT') as selects,
                    has_table_privilege(current_user, 'core.${table}', 'INSERT') as inserts,
                    has_table_privilege(current_user, 'core.${table}', 'UPDATE') as updates,
                    has_table_privilege(current_user, 'core.${table}', 'DELETE') as deletes`,
          )
          .pipe(Effect.orDie);
        expect([table, granted]).toEqual([table, { deletes: false, inserts: false, selects: true, updates: false }]);
      }
      // The grant is a fact of the privilege system, so the refusal is witnessed by an attempted write.
      const refused = yield* Effect.match(
        runtime.unsafe(
          `insert into core.access_catalog_snapshots (catalog_snapshot_id, digest, published_at)
           values (gen_random_uuid(), repeat('a', 64), now())`,
        ),
        {
          onFailure: (failure) => failure.pipe(findPostgresFailure, Option.getOrUndefined)?.code ?? 'none',
          onSuccess: (rows) => `accepted:${rows.length}`,
        },
      );
      expect(refused).toBe(PRIVILEGE);
      // The runtime still reads what the promotion published.
      yield* runtime.unsafe('select count(*) from core.access_catalog_snapshots').pipe(Effect.orDie);
    }),
  );
});
