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
  RETAIL_PORTAL_SELF_SERVICE_BASELINE_V2,
} from '../../shared/domain/profile-contracts.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';

/*
 * Catalog revision v3 of the Retail Portal Permissions (#2113) as a deployment meets it: a Binding enrolled before the
 * submit code keeps exactly the grants it holds, a Binding enrolled after holds every Self-Service code with the submit
 * code recorded as v3, and the successor of a Binding whose submit code was explicitly revoked does not get it back.
 */

const SUBMIT_CODE_MIGRATION = '20261226151123_retail-purchase-submit-permission-code';
const SUBMIT = 'retail.purchase.submit';
const ownerDirectory = fileURLToPath(new URL('../../drizzle/', import.meta.url));
const appDirectory = fileURLToPath(new URL('../../../../', import.meta.url));

/** The real CLI over an immutable journal prefix; the Effect migrator cannot run the older multi-command files. */
const migrateOwnerFrom = Effect.fn('RetailPurchaseSubmitPermission.migrateOwner')(function* migrateOwner(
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

const ensureProfile = Effect.fn('RetailPurchaseSubmitPermission.ensureProfile')(function* ensureProfile(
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
                ${`submit-v3-party-${partyId}`}, null, 'AUTHENTICATED', now(), 'AUTHORIZED_ONBOARDING',
                ${invocationId}::uuid, ${actorId}::uuid)`,
          'objects',
        ),
      ),
    ),
  );
  return ensured?.profile_id ?? (yield* Effect.die('No Retail profile'));
});

const transition = Effect.fn('RetailPurchaseSubmitPermission.transition')(function* transition(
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
                'submit-v3-enrollment', ${input.expected?.state ?? null}, ${input.expected?.revision ?? null}::integer,
                ${input.operation}, now(), 'Submit code proof', ${invocationId}::uuid, ${actorId}::uuid)`,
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

/** The codes whose latest transition in the Binding's current activation is a grant, with the revision it recorded. */
const currentGrantsOf = (admin: OwnerDatabase, tenantId: string, bindingId: string) =>
  admin
    .execute<{ readonly catalog_revision: string; readonly permission_code: string; readonly transition: string }>(
      sql`select distinct on (permission_code) permission_code, catalog_revision, transition
          from commerce_customer_context.retail_portal_permission_grant_transitions
          where tenant_id = ${tenantId}::uuid and retail_portal_profile_binding_id = ${bindingId}::uuid
          order by permission_code, binding_revision desc, revision desc`,
      'objects',
    )
    .pipe(
      Effect.map((rows) =>
        rows.flatMap((row) =>
          row.transition === 'GRANTED' ? [{ catalogRevision: row.catalog_revision, code: row.permission_code }] : [],
        ),
      ),
    );

/** An explicit administrative revocation of one code through the owner routine the permission Action calls. */
const revoke = Effect.fn('RetailPurchaseSubmitPermission.revoke')(function* revoke(
  admin: OwnerDatabase,
  scope: BackfillScope,
  bindingId: string,
  permissionCode: string,
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const invocationId = yield* crypto.uuidV4();
  const [row] = yield* admin.transaction((transaction) =>
    scoped(transaction, scope).pipe(
      Effect.andThen(
        transaction.execute<{ readonly outcome: string }>(
          sql`select outcome
              from commerce_customer_context.mutate_retail_portal_permission(${scope.tenantId}::uuid,
                ${scope.legalEntityId}::uuid, ${bindingId}::uuid, ${permissionCode}, 1, 1, 'REVOKE',
                'retail-portal-permission-catalog.v3', 'Submit code proof', ${invocationId}::uuid,
                ${scope.actorId}::uuid)`,
          'objects',
        ),
      ),
    ),
  );
  expect(row?.outcome).toBe('PERMISSION_REVOKED');
});

const sorted = (codes: readonly string[]) => EffectArray.sort(codes, Order.String);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer), { excludeTestServices: true })((suite) => {
  suite.effect(
    'keeps a pre-v3 Binding at its grants, gives a new Binding the submit code as v3 and never regrants a revoked one',
    () =>
      Effect.gen(function* retailPurchaseSubmitPermission() {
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
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-ccc-submit-code-' });
        const folders = readMigrations(ownerDirectory).map(({ name }) => name);
        // Custom migrations carry no snapshot, so each folder is copied with exactly the files it has.
        yield* Effect.forEach(
          folders.filter((folder) => folder < SUBMIT_CODE_MIGRATION),
          (folder) => fs.copy(`${ownerDirectory}${folder}`, `${directory}/${folder}`),
          { discard: true },
        );
        yield* migrateOwnerFrom(directory, connections);

        const tenantId = yield* crypto.uuidV4();
        const scope = { actorId: yield* crypto.uuidV4(), legalEntityId: yield* crypto.uuidV4(), tenantId };
        // Enrolled at catalog v2: the principal P is bound to the profile A.
        const earlier = yield* crypto.uuidV4();
        const profileA = yield* ensureProfile(admin, scope);
        const before = yield* transition(admin, scope, {
          operation: 'BIND',
          principalId: earlier,
          profileId: profileA,
        });
        const heldBefore = yield* grantsOf(admin, tenantId, before);
        expect(heldBefore).toStrictEqual(sorted(RETAIL_PORTAL_SELF_SERVICE_BASELINE_V2));

        // The owner at head.
        yield* Effect.forEach(
          folders.filter((folder) => folder >= SUBMIT_CODE_MIGRATION),
          (folder) => fs.copy(`${ownerDirectory}${folder}`, `${directory}/${folder}`),
          { discard: true },
        );
        yield* migrateOwnerFrom(directory, connections);

        // 1. The pre-v3 Binding keeps exactly the grants it held: the submit code is not granted by the migration.
        expect(yield* grantsOf(admin, tenantId, before)).toStrictEqual(heldBefore);

        // 2. A Binding enrolled at head holds every Self-Service code, the submit code recorded as catalog v3.
        const principal = yield* crypto.uuidV4();
        const profileC = yield* ensureProfile(admin, scope);
        const created = yield* transition(admin, scope, {
          operation: 'BIND',
          principalId: principal,
          profileId: profileC,
        });
        const heldAtHead = yield* currentGrantsOf(admin, tenantId, created);
        expect(sorted(heldAtHead.map(({ code }) => code))).toStrictEqual(sorted(RETAIL_PORTAL_SELF_SERVICE_BASELINE));
        expect(heldAtHead.find(({ code }) => code === SUBMIT)?.catalogRevision).toBe(
          'retail-portal-permission-catalog.v3',
        );

        // 3. The submit code is revoked explicitly. Its profile C is then retired into the survivor S and P is enrolled
        // for S: the successor is granted what the retired Binding still held, and not the revoked submit code.
        yield* revoke(admin, scope, created, SUBMIT);
        expect((yield* currentGrantsOf(admin, tenantId, created)).map(({ code }) => code)).not.toContain(SUBMIT);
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
          profileId: profileC,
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
                      ${profileC}::uuid, ${survivor}::uuid, 'party-1', 'merge-1', 'COMPLETED', 'SELECT_CANONICAL',
                      ${survivor}::uuid, 'ACTIVE', now(), ${caseInvocationId}::uuid, ${scope.actorId}::uuid,
                      'Submit code proof', 'submit-code-proof', 'PARTY_ALIAS', '{}'::jsonb, '{}'::jsonb)`,
              ),
            ),
            Effect.andThen(
              transaction.execute(
                sql`insert into commerce_customer_context.customer_profile_aliases(
                      tenant_id, legal_entity_id, alias_profile_id, canonical_profile_id, profile_reconciliation_case_id,
                      action_invocation_id, actor_principal_id, reason)
                    values (${tenantId}::uuid, ${scope.legalEntityId}::uuid, ${profileC}::uuid, ${survivor}::uuid,
                      ${caseId}::uuid, ${aliasInvocationId}::uuid, ${scope.actorId}::uuid, 'Submit code proof')`,
              ),
            ),
          ),
        );
        const successor = yield* transition(admin, scope, {
          operation: 'BIND',
          principalId: principal,
          profileId: survivor,
        });
        expect(sorted((yield* currentGrantsOf(admin, tenantId, successor)).map(({ code }) => code))).toStrictEqual(
          sorted(RETAIL_PORTAL_SELF_SERVICE_BASELINE_V2),
        );
      }),
    600_000,
  );
});
