import { fileURLToPath } from 'node:url';

import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Array as EffectArray, Effect, FileSystem, Layer, Order, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { SecureRandom } from 'effect/crypto';
import { ChildProcess } from 'effect/process';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { RETAIL_PORTAL_SELF_SERVICE_BASELINE } from '../../shared/domain/profile-contracts.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';

/*
 * The #325 migrations as a deployment runs them: by an owner that is neither a superuser nor exempt from row
 * level security, over bindings that already exist.
 */

const SCHEMA = 'commerce_customer_context';
const FIRST_PERMISSION_MIGRATION = '20261127164520_retail-portal-permission-grants';
/** The last migration this proof upgrades by an owner under RLS; the next one reads RLS tables with row_security off and so needs a migrator that bypasses it. */
const LAST_RLS_OWNER_MIGRATION = '20261127210000_profile-subject-proof';
const ownerDirectory = fileURLToPath(new URL('../../drizzle/', import.meta.url));
const appDirectory = fileURLToPath(new URL('../../../../', import.meta.url));

/** The real CLI over an immutable journal prefix; the Effect migrator cannot run the older multi-command files. */
const migrateOwnerFrom = Effect.fn('RetailPortalPermissionBackfill.migrateOwner')(function* migrateOwner(
  migrations: string,
  connections: { readonly admin: string; readonly runtime: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-ccc-permission-config-' });
  const configuration = `${directory}/drizzle.config.mjs`;
  yield* fs.writeFileString(
    configuration,
    `export default { dialect:'postgresql', out:${JSON.stringify(migrations)}, dbCredentials:{url:process.env.DATABASE_ADMIN_URL}, migrations:{schema:'drizzle',table:'__drizzle_migrations_commerce_customer_context'} };`,
  );
  const child = yield* ChildProcess.make(
    'mise',
    [
      'exec',
      '--',
      'pnpm',
      '--filter',
      '@app/commerce-customer-context',
      'exec',
      'drizzle-kit',
      'migrate',
      '--config',
      configuration,
    ],
    {
      cwd: appDirectory,
      env: { DATABASE_ADMIN_URL: connections.admin, DATABASE_URL: connections.runtime },
      extendEnv: true,
      stderr: 'pipe',
      stdin: 'ignore',
      stdout: 'pipe',
    },
  );
  const [status] = yield* Effect.all([child.exitCode, Stream.runDrain(child.stderr), Stream.runDrain(child.stdout)], {
    concurrency: 3,
  });
  expect(Number(status)).toBe(0);
});

const database = (connectionString: string) =>
  makeTestPgClient(connectionString).pipe(
    Effect.flatMap((client) => makeTestDatabaseFromClient(client, commerceCustomerContextRelations)),
  );
type OwnerDatabase = Effect.Success<ReturnType<typeof database>>;
interface BackfillScope {
  readonly actorId: string;
  readonly legalEntityId: string;
  readonly tenantId: string;
}

const scoped = (transaction: Pick<OwnerDatabase, 'execute'>, { legalEntityId, tenantId }: BackfillScope) =>
  transaction.execute(
    sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
  );

/** One Retail profile bound through the pre-#325 owner routines, and the revocation of that binding. */
const bindProfile = Effect.fn('RetailPortalPermissionBackfill.bindProfile')(function* bindProfile(
  admin: OwnerDatabase,
  scope: BackfillScope,
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const principalId = yield* crypto.uuidV4();
  const authBindingId = yield* crypto.uuidV4();
  const [ensureId, bindId, revokeId] = [yield* crypto.uuidV4(), yield* crypto.uuidV4(), yield* crypto.uuidV4()];
  const { actorId, legalEntityId, tenantId } = scope;
  const [ensured] = yield* admin.transaction((transaction) =>
    scoped(transaction, scope).pipe(
      Effect.andThen(
        transaction.execute<{ readonly profile_id: string }>(
          sql`select payload->'profileRef'->>'resourceId' as profile_id
              from commerce_customer_context.ensure_retail_profile(${tenantId}::uuid, ${legalEntityId}::uuid,
                ${`backfill-party-${principalId}`}, null, 'AUTHENTICATED', now(), 'AUTHORIZED_ONBOARDING',
                ${ensureId}::uuid, ${actorId}::uuid)`,
          'objects',
        ),
      ),
    ),
  );
  const profileId = ensured?.profile_id ?? (yield* Effect.die('No Retail profile'));
  const transition = (operation: 'BIND' | 'REVOKE', invocationId: string) =>
    admin.transaction((transaction) =>
      scoped(transaction, scope).pipe(
        Effect.andThen(
          transaction.execute<{ readonly binding_id: string }>(
            sql`select payload->'bindingRef'->>'resourceId' as binding_id
                from commerce_customer_context.mutate_retail_portal_binding(${tenantId}::uuid,
                  ${legalEntityId}::uuid, ${profileId}::uuid, ${principalId}::uuid, ${authBindingId}::uuid,
                  'backfill-enrollment', ${operation === 'BIND' ? null : 'ACTIVE'},
                  ${operation === 'BIND' ? null : 1}::integer, ${operation}, now(), 'Backfill proof',
                  ${invocationId}::uuid, ${actorId}::uuid)`,
            'objects',
          ),
        ),
      ),
    );
  const [bound] = yield* transition('BIND', bindId);
  const bindingId = bound?.binding_id ?? (yield* Effect.die('No Retail binding'));
  return { bindingId, revoke: transition('REVOKE', revokeId) };
});

it.live(
  'backfills Active bindings only, under a migrator that row level security applies to',
  () =>
    Effect.scoped(
      Effect.gen(function* retailPortalPermissionBackfill() {
        const crypto = yield* SecureRandom.SecureRandom;
        const fs = yield* FileSystem.FileSystem;
        const source = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
        const cluster = yield* database(source.admin.connectionString);
        const migrator = `ontos_test_migrator_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
        // Acquired first, so it is dropped after the database that holds everything it owns.
        yield* Effect.acquireRelease(
          cluster.execute(sql`create role ${sql.identifier(migrator)} nologin nosuperuser nobypassrls`),
          () => cluster.execute(sql`drop role ${sql.identifier(migrator)}`).pipe(Effect.orDie),
        );
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          mode: 'empty',
          purpose: 'github-325-portal-permission-backfill',
        });
        yield* isolated.migrateCoreSchema();
        const admin = yield* database(isolated.connections.admin.connectionString);

        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-ccc-permission-backfill-' });
        const folders = EffectArray.sort(yield* fs.readDirectory(ownerDirectory), Order.String);
        // Custom migrations carry no snapshot, so each folder is copied with exactly the files it has.
        yield* Effect.forEach(
          folders.filter((folder) => folder < FIRST_PERMISSION_MIGRATION),
          (folder) => fs.copy(`${ownerDirectory}${folder}`, `${directory}/${folder}`),
          { discard: true },
        );
        yield* migrateOwnerFrom(directory, {
          admin: isolated.connections.admin.connectionString,
          runtime: isolated.connections.runtime.connectionString,
        });

        const tenantId = yield* crypto.uuidV4();
        const scope = {
          actorId: yield* crypto.uuidV4(),
          legalEntityId: yield* crypto.uuidV4(),
          tenantId,
        };
        const active = yield* bindProfile(admin, scope);
        const revoked = yield* bindProfile(admin, scope);
        yield* revoked.revoke;

        const statements = yield* Effect.forEach(
          folders.filter((folder) => folder >= FIRST_PERMISSION_MIGRATION && folder <= LAST_RLS_OWNER_MIGRATION),
          (folder) => fs.readFileString(`${ownerDirectory}${folder}/migration.sql`),
        ).pipe(Effect.map((files) => files.flatMap((file) => file.split('--> statement-breakpoint'))));
        yield* admin.transaction((transaction) =>
          Effect.gen(function* upgradeAsTheOwner() {
            yield* transaction.execute(
              sql.raw(`do $owner$
                declare item record;
                begin
                  alter schema ${SCHEMA} owner to ${migrator};
                  for item in select oid::regclass::text as name from pg_class
                    where relnamespace = '${SCHEMA}'::regnamespace and relkind in ('r', 'p', 'v', 'm') loop
                    execute format('alter table %s owner to ${migrator}', item.name);
                  end loop;
                  for item in select oid::regprocedure::text as name from pg_proc
                    where pronamespace = '${SCHEMA}'::regnamespace loop
                    execute format('alter routine %s owner to ${migrator}', item.name);
                  end loop;
                end
              $owner$`),
            );
            yield* transaction.execute(sql`set local role ${sql.identifier(migrator)}`);
            yield* Effect.forEach(statements, (statement) => transaction.execute(sql.raw(statement)), {
              discard: true,
            });
          }),
        );

        const grants = yield* admin.execute<{
          readonly authority: string;
          readonly binding_id: string;
          readonly permission_code: string;
          readonly transition: string;
        }>(
          sql`select retail_portal_profile_binding_id::text as binding_id, permission_code, transition, authority
              from commerce_customer_context.retail_portal_permission_grant_transitions
              where tenant_id = ${tenantId}::uuid`,
          'objects',
        );
        expect(grants.filter(({ binding_id }) => binding_id === revoked.bindingId)).toStrictEqual([]);
        expect(grants.every((row) => row.authority === 'MIGRATED_BASELINE' && row.transition === 'GRANTED')).toBe(true);
        expect(
          EffectArray.sort(
            grants.filter(({ binding_id }) => binding_id === active.bindingId).map((row) => row.permission_code),
            Order.String,
          ),
        ).toStrictEqual(EffectArray.sort(RETAIL_PORTAL_SELF_SERVICE_BASELINE, Order.String));

        const forced = yield* admin.execute<{ readonly forced: boolean; readonly name: string }>(
          sql`select relname as name, relforcerowsecurity as forced from pg_class
              where relnamespace = 'commerce_customer_context'::regnamespace
                and relname in ('retail_portal_permission_grant_transitions', 'retail_portal_profile_bindings')
              order by relname`,
          'objects',
        );
        expect(forced).toStrictEqual([
          { forced: true, name: 'retail_portal_permission_grant_transitions' },
          { forced: true, name: 'retail_portal_profile_bindings' },
        ]);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  300_000,
);
