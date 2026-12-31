import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { makeReleasedFieldPaths } from '../../src/access/enforcement/released-field-paths.ts';
import type { ReleasedFieldPathsService } from '../../src/access/enforcement/released-field-paths.ts';
import { AccessFieldGroupSchema } from '../../src/authorization/access-declaration.ts';
import type { AccessFieldGroup } from '../../src/authorization/access-declaration.ts';
import { coreRelations } from '../../src/db/schema.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../src/testing/isolated-native-database.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';

const PARENT = 'orders.core.order.detail';
const GROUP = 'orders.core.order.contact';
const DECLARED = [
  Schema.decodeSync(AccessFieldGroupSchema)({
    fieldClass: 'personal',
    fields: ['email'],
    key: GROUP,
    kind: 'field_read',
    modes: ['run'],
    placement: { group: 'orders', level: 'basic' },
    risk: 'sensitive',
    selectors: [],
  }),
];

const entry = (fields: readonly string[]) =>
  JSON.stringify({
    fieldClass: 'personal',
    fields,
    key: GROUP,
    kind: 'field_read',
    modes: ['run'],
    parentKey: PARENT,
    placement: { group: 'orders', level: 'basic' },
    risk: 'sensitive',
    searchAliasesRecorded: true,
    selectors: [],
  });

const fieldsOf = (groups: readonly AccessFieldGroup[]) =>
  [...new Set(groups.flatMap(({ fields }) => fields))].toSorted();

/** The fields one process governs now. */
const pathsOf = (released: ReleasedFieldPathsService) => released.governed(PARENT, DECLARED).pipe(Effect.map(fieldsOf));

it.layer(NodeCrypto.layer.pipe(Layer.provideMerge(NodeServices.layer)), { excludeTestServices: true })(
  'released field paths over PostgreSQL',
  (suite) => {
    suite.effect(
      'two processes see a publication at the next read after its commit, and nothing of one rolled back',
      () =>
        Effect.gen(function* publicationsAcrossProcesses() {
          const isolated = yield* makeIsolatedNativeDatabaseFixture({
            mode: 'empty',
            purpose: 'stabilization-1287-core-operation-fence',
          });
          yield* isolated.migrateCoreSchema();
          const admin = yield* makeTestPgClient(isolated.connections.admin.connectionString);
          const runtime = yield* makeTestPgClient(isolated.connections.runtime.connectionString);
          const executor = yield* makeTestDatabaseFromClient(runtime, coreRelations);
          const processes = [makeReleasedFieldPaths({ executor }), makeReleasedFieldPaths({ executor })];
          const paths = Effect.all(processes.map(pathsOf));
          const publish = Effect.fnUntraced(function* publish(digit: string, fields: readonly string[]) {
            const snapshot = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
            yield* admin.unsafe(
              `insert into core.access_catalog_snapshots (catalog_snapshot_id, digest, published_at)
           values ($1, $2, clock_timestamp())`,
              [snapshot, digit.repeat(64)],
            );
            yield* admin.unsafe(
              `insert into core.access_catalog_entries (catalog_snapshot_id, capability_key, entry_json)
           values ($1, $2, $3::text::jsonb)`,
              [snapshot, GROUP, entry(fields)],
            );
          });
          expect(yield* paths).toEqual([['email'], ['email']]);
          yield* admin.withTransaction(
            Effect.gen(function* publishFirst() {
              yield* publish('a', ['email', 'phone']);
              expect(yield* paths).toEqual([['email'], ['email']]);
            }),
          );
          const first = [
            ['email', 'phone'],
            ['email', 'phone'],
          ];
          expect(yield* paths).toEqual(first);
          yield* Effect.ignore(
            admin.withTransaction(publish('b', ['email']).pipe(Effect.andThen(Effect.fail('rolled back')))),
          );
          expect(yield* paths).toEqual(first);
          // A path an earlier release protected stays governed after a later one drops it.
          yield* admin.withTransaction(publish('c', ['email', 'street']));
          expect(yield* paths).toEqual([
            ['email', 'phone', 'street'],
            ['email', 'phone', 'street'],
          ]);
        }).pipe(Effect.scoped),
    );
  },
);
