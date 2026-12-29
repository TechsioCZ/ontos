import { readMigrations } from '../../../../scripts/migration-reader.mts';
import { fileURLToPath } from 'node:url';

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
import {
  RETAIL_PORTAL_SELF_SERVICE_BASELINE,
  RETAIL_PORTAL_SELF_SERVICE_BASELINE_V1,
} from '../../shared/domain/profile-contracts.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';

/*
 * Catalog revision v2 of the Retail Portal Permissions (#1932) as a deployment meets it: bindings enrolled before the
 * Cart codes keep exactly the grants they hold, a binding enrolled after holds all ten, and the successor of a
 * pre-v2 binding is granted no Cart code it never held.
 */

const CART_CODES_MIGRATION = '20261221090600_retail-cart-permission-codes';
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

const ensureProfile = Effect.fn('RetailCartPermissionCodes.ensureProfile')(function* ensureProfile(
  admin: OwnerDatabase,
  scope: BackfillScope,
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const [partyId, invocationId] = [yield* crypto.uuidV4(), yield* crypto.uuidV4()];
  const { actorId, legalEntityId, tenantId } = scope;
  const [ensured] = yield* admin.transaction((transaction) =>
    scoped(transaction, scope).pipe(
      Effect.andThen(
        transaction.execute<{ readonly profile_id: string }>(
          sql`select payload->'profileRef'->>'resourceId' as profile_id
              from commerce_customer_context.ensure_retail_profile(${tenantId}::uuid, ${legalEntityId}::uuid,
                ${`cart-v2-party-${partyId}`}, null, 'AUTHENTICATED', now(), 'AUTHORIZED_ONBOARDING',
                ${invocationId}::uuid, ${actorId}::uuid)`,
          'objects',
        ),
      ),
    ),
  );
  return ensured?.profile_id ?? (yield* Effect.die('No Retail profile'));
});

const transition = Effect.fn('RetailCartPermissionCodes.transition')(function* transition(
  admin: OwnerDatabase,
  scope: BackfillScope,
  input: {
    readonly expected?: { readonly revision: number; readonly state: string };
    readonly operation: 'BIND' | 'REVOKE';
    readonly principalId: string;
    readonly profileId: string;
  },
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const [authBindingId, invocationId] = [yield* crypto.uuidV4(), yield* crypto.uuidV4()];
  const { actorId, legalEntityId, tenantId } = scope;
  const [row] = yield* admin.transaction((transaction) =>
    scoped(transaction, scope).pipe(
      Effect.andThen(
        transaction.execute<{ readonly binding_id: string }>(
          sql`select payload->'bindingRef'->>'resourceId' as binding_id
              from commerce_customer_context.mutate_retail_portal_binding(${tenantId}::uuid,
                ${legalEntityId}::uuid, ${input.profileId}::uuid, ${input.principalId}::uuid, ${authBindingId}::uuid,
                'cart-v2-enrollment', ${input.expected?.state ?? null}, ${input.expected?.revision ?? null}::integer,
                ${input.operation}, now(), 'Cart codes proof', ${invocationId}::uuid, ${actorId}::uuid)`,
          'objects',
        ),
      ),
    ),
  );
  return input.operation === 'BIND'
    ? (row?.binding_id ?? (yield* Effect.die('No Retail binding')))
    : (row?.binding_id ?? '');
});

const grantsOf = (admin: OwnerDatabase, tenantId: string, bindingId: string) =>
  admin
    .execute<{ readonly permission_code: string; readonly transition: string }>(
      sql`select permission_code, transition
          from commerce_customer_context.retail_portal_permission_grant_transitions
          where tenant_id = ${tenantId}::uuid and retail_portal_profile_binding_id = ${bindingId}::uuid
          order by permission_code`,
      'objects',
    )
    .pipe(Effect.map((rows) => rows.map(({ permission_code }) => permission_code)));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer), { excludeTestServices: true })((suite) => {
  suite.effect(
    'keeps a pre-v2 Binding at its grants, gives a new Binding every head code and its successor none it never held',
    () =>
      Effect.gen(function* retailCartPermissionCodes() {
        const crypto = yield* SecureRandom.SecureRandom;
        const fs = yield* FileSystem.FileSystem;
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          mode: 'empty',
          purpose: 'github-325-portal-permission-backfill',
        });
        yield* isolated.migrateCoreSchema();
        const admin = yield* database(isolated.connections.admin.connectionString);
        const connections = {
          admin: isolated.connections.admin.connectionString,
          runtime: isolated.connections.runtime.connectionString,
        };
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-ccc-cart-codes-' });
        const migrations = readMigrations(ownerDirectory);
        const folders = migrations.map(({ name }) => name);
        // Custom migrations carry no snapshot, so each folder is copied with exactly the files it has.
        yield* Effect.forEach(
          folders.filter((folder) => folder < CART_CODES_MIGRATION),
          (folder) => fs.copy(`${ownerDirectory}${folder}`, `${directory}/${folder}`),
          { discard: true },
        );
        // The pre-Cart branches both describe guest_sessions. Their snapshot-only join has no Cart ancestor.
        // Supply its metadata for Drizzle's conflict check, leaving its SQL in journal order for the head run.
        const join = '20261223090000_main-source-convergence';
        yield* fs.makeDirectory(`${directory}/${join}`);
        yield* fs.copyFile(`${ownerDirectory}${join}/snapshot.json`, `${directory}/${join}/snapshot.json`);
        yield* migrateOwnerFrom(directory, connections);

        const tenantId = yield* crypto.uuidV4();
        const scope = {
          actorId: yield* crypto.uuidV4(),
          legalEntityId: yield* crypto.uuidV4(),
          tenantId,
        };
        // Enrolled before the Cart codes: the principal P is bound to the profile A.
        const principal = yield* crypto.uuidV4();
        const profileA = yield* ensureProfile(admin, scope);
        const before = yield* transition(admin, scope, {
          operation: 'BIND',
          principalId: principal,
          profileId: profileA,
        });
        const heldBefore = yield* grantsOf(admin, tenantId, before);
        expect(heldBefore).toStrictEqual(EffectArray.sort(RETAIL_PORTAL_SELF_SERVICE_BASELINE_V1, Order.String));

        // The owner at head.
        yield* migrateOwnerFrom(ownerDirectory, connections);

        // 1. The pre-v2 Binding keeps exactly the grants it held: no Cart code is regranted.
        expect(yield* grantsOf(admin, tenantId, before)).toStrictEqual(heldBefore);

        // 2. A Binding enrolled at head holds every Self-Service code of the head catalog, the Cart codes included.
        const other = yield* crypto.uuidV4();
        const profileC = yield* ensureProfile(admin, scope);
        const created = yield* transition(admin, scope, {
          operation: 'BIND',
          principalId: other,
          profileId: profileC,
        });
        expect(yield* grantsOf(admin, tenantId, created)).toStrictEqual(
          EffectArray.sort(RETAIL_PORTAL_SELF_SERVICE_BASELINE, Order.String),
        );
        expect(RETAIL_PORTAL_SELF_SERVICE_BASELINE).toEqual(
          expect.arrayContaining(['retail.cart.read', 'retail.cart.prepare']),
        );

        // 3. The successor of the pre-v2 Binding: the reconciliation retires profile A into the survivor S, and P is
        // enrolled for S. It is granted what the retired Binding held, and no Cart code it never held.
        const survivor = yield* ensureProfile(admin, scope);
        const [caseId, caseInvocationId, aliasInvocationId] = [
          yield* crypto.uuidV4(),
          yield* crypto.uuidV4(),
          yield* crypto.uuidV4(),
        ];
        yield* transition(admin, scope, {
          expected: { revision: 1, state: 'ACTIVE' },
          operation: 'REVOKE',
          principalId: principal,
          profileId: profileA,
        });
        yield* admin.transaction((transaction) =>
          scoped(transaction, scope).pipe(
            Effect.andThen(
              transaction.execute(
                sql`insert into commerce_customer_context.profile_reconciliation_cases(
                      profile_reconciliation_case_id, tenant_id, legal_entity_id, profile_kind, source_profile_id,
                      colliding_profile_id, canonical_party_resource_id, merge_resource_id, lifecycle, resolution_kind,
                      canonical_profile_id, resulting_state, resolved_at, action_invocation_id, actor_principal_id, reason,
                      source_correlation_ref, trigger, target_subject, canonicalization_evidence)
                    values (${caseId}::uuid, ${tenantId}::uuid, ${scope.legalEntityId}::uuid, 'RETAIL',
                      ${profileA}::uuid, ${survivor}::uuid, 'party-1', 'merge-1', 'COMPLETED', 'SELECT_CANONICAL',
                      ${survivor}::uuid, 'ACTIVE', now(), ${caseInvocationId}::uuid, ${scope.actorId}::uuid, 'Cart codes proof',
                      'cart-codes-proof', 'PARTY_ALIAS', '{}'::jsonb, '{}'::jsonb)`,
              ),
            ),
            Effect.andThen(
              transaction.execute(
                sql`insert into commerce_customer_context.customer_profile_aliases(
                      tenant_id, legal_entity_id, alias_profile_id, canonical_profile_id, profile_reconciliation_case_id,
                      action_invocation_id, actor_principal_id, reason)
                    values (${tenantId}::uuid, ${scope.legalEntityId}::uuid, ${profileA}::uuid, ${survivor}::uuid,
                      ${caseId}::uuid, ${aliasInvocationId}::uuid, ${scope.actorId}::uuid, 'Cart codes proof')`,
              ),
            ),
          ),
        );
        const successor = yield* transition(admin, scope, {
          operation: 'BIND',
          principalId: principal,
          profileId: survivor,
        });
        const heldBySuccessor = yield* grantsOf(admin, tenantId, successor);
        expect(heldBySuccessor).toStrictEqual(EffectArray.sort(RETAIL_PORTAL_SELF_SERVICE_BASELINE_V1, Order.String));
        expect(heldBySuccessor.some((code) => code.startsWith('retail.cart.'))).toBe(false);
      }),
    600_000,
  );
});
