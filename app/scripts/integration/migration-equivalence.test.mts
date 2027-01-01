import { fileURLToPath } from 'node:url';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/pg-core/effect/session';
import { Config, ConfigProvider, Context, Effect, Layer, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { CORE_MIGRATION_MANIFEST } from '../../packages/core-runtime/scripts/migration-equivalence.mts';
import { makeTestDatabaseFromClient, makeTestPgSession } from '../../packages/core-runtime/tests/support/database.ts';
import { PARTY_MIGRATION_MANIFESTS } from '../../verticals/party-registry/scripts/migration-equivalence.mts';
import {
  policyMismatches,
  rolePrivilegeMismatches,
  routineMismatches,
} from '../../verticals/party-registry/scripts/database-role-contract.mts';
import { PARTY_REGISTRY_WORKER_PARTY_TABLES } from '../../verticals/party-registry/src/db/database-grants.ts';
import { CONTACTS_TABLES } from '../../verticals/party-registry/src/db/engagement-schema.ts';
import { PARTY_TABLES, partyRelations } from '../../verticals/party-registry/src/db/schema.ts';
import {
  convergeMigrationHistories,
  loadConvergentMigrationSource,
  migrationDatabaseLayer,
  topLevelCommands,
} from '../migration-convergence.mts';
import {
  MIGRATION_EQUIVALENCES,
  MIGRATION_MERGES,
  MigrationLedgerRowSchema,
  MigrationEquivalenceError,
  planEquivalentMigrations,
} from '../migration-equivalence.mts';
import {
  explicitEntries,
  grantExplicitRole,
  grantSharedRuntimeRole,
  legacySharedEntries,
} from '../postgres/runtime-role-bootstrap.mts';

const manifests = [CORE_MIGRATION_MANIFEST, ...PARTY_MIGRATION_MANIFESTS];

/** Explicit disposable loopback endpoint only; never consult workspace configuration or dotenv. */
const testUrl = Config.schema(Schema.Redacted(Schema.String), 'MIGRATION_EQUIVALENCE_TEST_DATABASE_URL');
const fixtureMarker = Config.schema(Schema.Literals(['owned-postgres18']), 'MIGRATION_EQUIVALENCE_TEST_SANDBOX');

const journalSnapshot = (client: PgClient.PgClient, table: string) =>
  client.unsafe<{ row: string }>(
    `select to_jsonb(journal)::text as row from drizzle."${table}" as journal order by id`,
  );

// Keep the demo journal at its last pre-R2 schema. The same convergence pass must now upgrade populated
// tables; fresh and the older main prefix still exercise their original paths.
const lastInlineMigration = '20261230174109_legal_vertigo';
const imageMigrations = [
  '20261231212000_media-rendition-objects',
  '20261231215244_staged-images',
  '20261231221154_stage-retention',
  '20261231223638_proposal-images',
  '20261231225918_proposal-protection',
  '20261231230632_proposal-writer',
];

const seedInlineImage = Effect.fn('MigrationEquivalence.seedInlineImage')(function* seedInlineImage(
  client: PgClient.PgClient,
) {
  expect(yield* client`select name from drizzle.__drizzle_migrations_core order by name desc limit 1`).toEqual([
    { name: lastInlineMigration },
  ]);
  const crypto = yield* SecureRandom.SecureRandom;
  const tenant = yield* crypto.uuidV4();
  const asset = yield* crypto.uuidV4();
  yield* client`insert into core.tenants (tenant_id, slug, name, status, default_locale)
    values (${tenant}, 'inline-image', 'Image fixture', 'active', 'cs')`;
  yield* client`insert into core.media_assets (tenant_id, media_asset_id, ingestion_source, storage_provider,
      storage_key, display_filename, mime_type, byte_size, content_sha256, sealed_at, processing_status)
    values (${tenant}, ${asset}, 'system', 'database', ${`media-asset/${asset}`}, 'fixture.jpg', 'image/jpeg', 4,
      encode(sha256(decode('ffd8ff01','hex')), 'hex'), now(), 'ready')`;
  yield* client`insert into core.media_asset_renditions
      (tenant_id, media_asset_id, rendition, mime_type, byte_size, width, height, content_sha256, bytes)
    select ${tenant}, ${asset}, kind, 'image/jpeg', octet_length(body), size, size, encode(sha256(body), 'hex'), body
    from (values ('full', 2, decode('ffd8ff01','hex')), ('thumbnail', 1, decode('ffd8ff02','hex'))) v(kind, size, body)`;
  yield* client`insert into core.media_links
      (tenant_id, media_asset_id, link_source, target_module_key, target_resource_type, target_resource_id, link_kind)
    values (${tenant}, ${asset}, 'system', 'fixture', 'product', 'item', 'gallery')`;
  yield* client`insert into core.media_public_grants (tenant_id, media_asset_id, public_id)
    values (${tenant}, ${asset}, gen_random_uuid())`;

  // Compare whole rows, including bytea, IDs, timestamps, links and grants. Only the new defaults may differ.
  const assetDefaults = client`jsonb_build_object('image_stage_provider', null, 'image_stage_owner', null,
    'image_stage_thumbnail_sha256', null, 'image_stage_repeated', false, 'image_stage_writer_id', null,
    'image_stage_invocation_id', null, 'image_stage_verified_at', null)`;
  const renditionDefaults = client`jsonb_build_object('storage_provider', null, 'storage_key', null)`;
  const snapshot = (legacy: boolean) => client<{ row: string }>`
    select jsonb_build_array(
      to_jsonb(a) || ${legacy ? assetDefaults : client`'{}'::jsonb`},
      to_jsonb(r) || ${legacy ? renditionDefaults : client`'{}'::jsonb`}, l, g)::text as row
    from core.media_assets a join core.media_asset_renditions r using (tenant_id, media_asset_id)
    join core.media_links l using (tenant_id, media_asset_id)
    join core.media_public_grants g using (tenant_id, media_asset_id)
    where a.tenant_id = ${tenant} and a.media_asset_id = ${asset} order by r.rendition`;
  const before = yield* snapshot(true);
  expect(before).toHaveLength(2);
  return () =>
    Effect.gen(function* assertInlineImage() {
      const journal = yield* client<{ name: string }>`select name from drizzle.__drizzle_migrations_core
      where name > ${lastInlineMigration} order by id`;
      expect(journal.map(({ name }) => name).filter((name) => imageMigrations.includes(name))).toEqual(imageMigrations);
      expect(yield* snapshot(false)).toEqual(before);
    });
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer), { excludeTestServices: true })((suite) => {
  suite.effect(
    'PostgreSQL18 proves fresh/main/demo convergence, real locking, immutable rows, reruns and exact Party security',
    () =>
      Effect.scoped(
        Effect.gen(function* disposablePostgresProof() {
          yield* fixtureMarker;
          const baseUrl = new URL(Redacted.value(yield* testUrl));
          expect(['localhost', '127.0.0.1']).toContain(baseUrl.hostname);
          expect(baseUrl.pathname).toBe('/postgres');
          const admin = yield* makeTestPgSession(baseUrl.href);
          const sources = yield* Effect.forEach(manifests, (manifest) => loadConvergentMigrationSource(manifest), {
            concurrency: 1,
          });
          // Cluster-local fixture roles only. This cluster belongs to the invoking disposable test job.
          for (const role of [
            'ontos_runtime',
            'shell_gateway_issuer',
            'party_registry_runtime',
            'party_registry_worker',
          ]) {
            const existing = yield* admin.unsafe('select 1 from pg_catalog.pg_roles where rolname = $1', [role]);
            if (existing.length === 0) {
              yield* admin.unsafe(`create role "${role}" login noinherit nosuperuser nobypassrls`);
            }
          }
          const securitySnapshots: (readonly { readonly fingerprint: string }[])[] = [];
          for (const lineage of ['fresh', 'main', 'demo'] as const) {
            yield* Effect.scoped(
              Effect.gen(function* lineageProof() {
                const crypto = yield* SecureRandom.SecureRandom;
                const database = `ontos_equivalence_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
                yield* Effect.acquireRelease(admin.unsafe(`create database "${database}"`), () =>
                  admin.unsafe(`drop database "${database}" with (force)`).pipe(Effect.orDie),
                );
                const url = new URL(baseUrl);
                url.pathname = `/${database}`;
                const session = yield* makeTestPgSession(url.href);
                const observer = yield* makeTestPgSession(url.href);
                const db = yield* makeWithDefaults().pipe(Effect.provideService(PgClient.PgClient, session));
                const originals = new Map<string, readonly { row: string }[]>();
                if (lineage !== 'fresh') {
                  for (const source of sources) {
                    const plan = yield* planEquivalentMigrations(source.manifest.history, source.migrations, []);
                    const mainAliases = new Set<string>(
                      MIGRATION_EQUIVALENCES.filter((pair) => pair.history === source.manifest.history).map(
                        (pair) => pair.main,
                      ),
                    );
                    const seeded =
                      lineage === 'demo'
                        ? source.migrations.filter(
                            (migration) =>
                              !mainAliases.has(migration.name) &&
                              (source.manifest.history !== 'core' || migration.name <= lastInlineMigration) &&
                              migration.name !== MIGRATION_MERGES[source.manifest.history],
                          )
                        : plan.migrations.filter(
                            (migration) =>
                              migration.name !== MIGRATION_MERGES[source.manifest.history] &&
                              (source.manifest.history !== 'core' || migration.name < '20261021'),
                          );
                    yield* migrate(
                      seeded.map((migration) => ({
                        ...migration,
                        sql: migration.sql.flatMap(topLevelCommands),
                      })),
                      db._.session,
                      {
                        migrationsFolder: source.manifest.folder,
                        migrationsSchema: 'drizzle',
                        migrationsTable: `__drizzle_migrations_${source.manifest.history}`,
                      },
                    );
                    const table = `__drizzle_migrations_${source.manifest.history}`;
                    originals.set(table, yield* journalSnapshot(session, table));
                  }
                }
                const checkImage = lineage === 'demo' ? yield* seedInlineImage(session) : () => Effect.void;
                let lockObserved = false;
                const lockProbe = Effect.gen(function* inspectTransactionLock() {
                  const rows = yield* observer.unsafe<{ acquired: boolean }>(
                    "select pg_try_advisory_lock(hashtext('ontos.exact-migration-equivalence'), 1) as acquired",
                  );
                  expect(rows).toEqual([{ acquired: false }]);
                  lockObserved = true;
                });
                yield* convergeMigrationHistories(
                  sources,
                  lockProbe.pipe(
                    Effect.mapError(
                      () => new MigrationEquivalenceError({ history: 'core', reason: 'Disposable lock probe failed' }),
                    ),
                  ),
                ).pipe(Effect.provideService(PgClient.PgClient, session));
                expect(lockObserved).toBe(true);
                yield* checkImage();
                for (const [table, before] of originals) {
                  expect((yield* journalSnapshot(session, table)).slice(0, before.length)).toEqual(before);
                }
                yield* Schema.decodeUnknownEffect(Schema.Array(MigrationLedgerRowSchema))(
                  yield* db.execute(
                    sql`select id, name, hash, created_at from drizzle.__drizzle_migrations_core limit 1`,
                    'objects',
                  ),
                );
                const after = yield* Effect.forEach(
                  sources,
                  (source) => journalSnapshot(session, `__drizzle_migrations_${source.manifest.history}`),
                  { concurrency: 1 },
                );
                yield* convergeMigrationHistories(sources).pipe(Effect.provideService(PgClient.PgClient, session));
                const rerun = yield* Effect.forEach(
                  sources,
                  (source) => journalSnapshot(session, `__drizzle_migrations_${source.manifest.history}`),
                  { concurrency: 1 },
                );
                expect(rerun).toEqual(after);
                yield* checkImage();
                // The migration connection (the fixture admin role) inherits configured budgets, not new ceilings.
                yield* admin.unsafe(`alter role current_user in database "${database}" set statement_timeout = '45s'`);
                yield* admin.unsafe(`alter role current_user in database "${database}" set lock_timeout = '15s'`);
                yield* Effect.scoped(
                  Effect.gen(function* inheritedMigrationBudgets() {
                    const migration = yield* Layer.build(
                      migrationDatabaseLayer('core').pipe(Layer.provide(Reactivity.layer)),
                    );
                    const migrationClient = Context.get(migration, PgClient.PgClient);
                    const budgets = yield* migrationClient.unsafe<{ lock_timeout: string; statement_timeout: string }>(
                      "select current_setting('lock_timeout') as lock_timeout, current_setting('statement_timeout') as statement_timeout",
                    );
                    expect(budgets).toEqual([{ lock_timeout: '15s', statement_timeout: '45s' }]);
                  }).pipe(
                    Effect.provideService(
                      ConfigProvider.ConfigProvider,
                      ConfigProvider.fromUnknown({ DATABASE_ADMIN_URL: url.href }),
                    ),
                  ),
                );
                // Exercise the exact production CLI, including its native snapshot checks.
                const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
                for (const owner of ['core', 'party']) {
                  const code = yield* spawner.exitCode(
                    ChildProcess.make(
                      process.execPath,
                      [fileURLToPath(new URL('../migration-convergence-cli.mts', import.meta.url)), owner],
                      {
                        cwd: fileURLToPath(new URL('../../', import.meta.url)),
                        env: { DATABASE_ADMIN_URL: url.href, DATABASE_URL: url.href },
                        extendEnv: true,
                        stderr: 'inherit',
                        stdout: 'inherit',
                      },
                    ),
                  );
                  expect(code).toBe(0);
                }
                const afterCli = yield* Effect.forEach(
                  sources,
                  (source) => journalSnapshot(session, `__drizzle_migrations_${source.manifest.history}`),
                  { concurrency: 1 },
                );
                expect(afterCli).toEqual(after);
                yield* checkImage();

                // Apply the existing production grant compiler, not a test reimplementation.
                for (const entry of legacySharedEntries) {
                  yield* grantSharedRuntimeRole(session, entry);
                }
                for (const entry of explicitEntries.filter((item) =>
                  ['party_registry_request', 'party_registry_worker', 'shell_gateway_issuer'].includes(
                    item.identity.id,
                  ),
                )) {
                  yield* grantExplicitRole(session, entry);
                }
                const partyDb = yield* makeTestDatabaseFromClient(session, partyRelations);
                expect(
                  yield* policyMismatches(partyDb, 'party', PARTY_TABLES, PARTY_REGISTRY_WORKER_PARTY_TABLES),
                ).toEqual([]);
                expect(
                  yield* policyMismatches(partyDb, 'contacts', CONTACTS_TABLES, PARTY_REGISTRY_WORKER_PARTY_TABLES),
                ).toEqual([]);
                expect(yield* rolePrivilegeMismatches(partyDb, 'party')).toEqual([]);
                expect(yield* rolePrivilegeMismatches(partyDb, 'contacts')).toEqual([]);
                expect(yield* routineMismatches(partyDb, 'contacts', baseUrl.username)).toEqual([]);
                const fingerprint = yield* session.unsafe<{ fingerprint: string }>(`
            select md5(string_agg(row_to_json(p)::text, '' order by schemaname, tablename, policyname)) as fingerprint
            from pg_catalog.pg_policies as p where schemaname in ('core', 'party', 'contacts')`);
                securitySnapshots.push(fingerprint);
              }),
            );
          }
          expect(securitySnapshots).toHaveLength(3);
          expect(securitySnapshots[1]).toEqual(securitySnapshots[0]);
          expect(securitySnapshots[2]).toEqual(securitySnapshots[0]);
        }),
      ),
  );
});
