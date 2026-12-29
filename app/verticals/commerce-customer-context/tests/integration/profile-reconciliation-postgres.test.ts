import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { ORDER_BUYER_PORTAL_ROLE } from '@app/commerce-order-contracts/portal-roles';
import { ActionRuntime, ContextAccessLive, ReadRuntime, scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { legalEntityScopeId } from '@app/core-runtime/access/bootstrap';
import { LegalEntityIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { accessPortalAssignmentId, accessPortalRoleId } from '@app/core-runtime/access/portal';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import {
  PRICING_CUSTOMER_ALTERNATIVES_PORTAL_ROLE,
  PRICING_CUSTOMER_PORTAL_ROLE,
} from '@app/pricing-contracts/portal-roles';
import { PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE } from '@app/privacy-contracts/portal-roles';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import {
  Array as EffectArray,
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Order,
  Redacted,
  Schema,
  Stream,
} from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { ProfileReconciliationOwnerVerification } from '../../shared/actions/resolve-profile-reconciliation.ts';
import { ProfileReconciliationReadRequestSchema } from '../../shared/apis/profile-reconciliation-read.ts';
import { RetailAccessDecisionRequestSchema } from '../../shared/apis/retail-access-decision.ts';
import {
  RECONCILIATION_REQUIRED_OWNERS,
  RETAIL_PORTAL_SELF_SERVICE_BASELINE,
} from '../../shared/domain/profile-contracts.ts';
import type { ReconciliationOwner, RetailPortalPermissionCode } from '../../shared/domain/profile-contracts.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { archiveCustomerProfileAction } from '../../src/actions/archive-customer-profile.action.ts';
import { bindRetailPortalProfileAction } from '../../src/actions/bind-retail-portal-profile.action.ts';
import { endReconciliationAddressFactsAction } from '../../src/actions/end-reconciliation-address-facts.action.ts';
import { endReconciliationPaymentTermAction } from '../../src/actions/end-reconciliation-payment-term.action.ts';
import { openProfileReconciliationAction } from '../../src/actions/open-profile-reconciliation.action.ts';
import { recordAddressBookReconciliationDecisionAction } from '../../src/actions/record-address-book-reconciliation-decision.action.ts';
import { removeSavedAddressAction } from '../../src/actions/remove-saved-address.action.ts';
import { resolveProfileReconciliationAction } from '../../src/actions/resolve-profile-reconciliation.action.ts';
import { retireReconciliationRetailBindingsAction } from '../../src/actions/retire-reconciliation-retail-bindings.action.ts';
import { revokeRetailPortalPermissionAction } from '../../src/actions/revoke-retail-portal-permission.action.ts';
import { revokeRetailPortalProfileBindingAction } from '../../src/actions/revoke-retail-portal-profile-binding.action.ts';
import { profileReconciliationReadRead } from '../../src/api/profile-reconciliation-read.read.ts';
import { retailAccessDecisionRead } from '../../src/api/retail-access-decision.read.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import { partyRegistryGuestResolverFactoryLive } from '../../src/integrations/party-registry-guest-resolver.ts';
import { partyRegistryRetailPartyResolverFactoryLive } from '../../src/integrations/party-registry-retail-party-resolver.ts';
import {
  profileReactivationEligibilityEvaluatorFactoryLive,
  profileReconfirmationPolicyUnavailableLive,
} from '../../src/integrations/profile-reactivation-eligibility.ts';
import { commerceCustomerContextOwnerAuthorizationOverlayLive } from '../../src/persistence/owner-authorization-overlay.ts';
import { reconcilePartyMergePersistenceForTransaction } from '../../src/persistence/profile-persistence.ts';
import { CART_JOURNEY_OWNER_ROLES } from '../../src/portal-access/retail-binding-portal-access.ts';
import { RETAIL_CUSTOMER_PORTAL_ROLE } from '../../src/portal-access/portal-roles.ts';
import { retailPortalBindingActivationSource } from '../../src/portal-access/portal-sources.ts';
import { profileCounterpartyRoleEligibilityResolverFactoryLive } from '../../src/profile-counterparty-role-eligibility.ts';
import {
  ProfileReconciliationOwnerVerifier,
  profileReconciliationOwnerVerifierUnavailable,
} from '../../src/profile-reconciliation-owner-verifier.ts';
import type { ProfileReconciliationOwnerVerifierService } from '../../src/profile-reconciliation-owner-verifier.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/*
 * #327 on real PostgreSQL: the whole owner migration chain, the registered Actions and Reads, and the owner
 * routines under the runtime role, over two Retail profiles of one merged Party.
 *
 * No APPROVAL or CONNECTOR_CORRELATION owner publishes reconciliation evidence yet, so a deployment keeps a case
 * open. `externalOwnersStandIn` exists only to prove what this module does once such evidence exists; it is no
 * evidence that either owner is done.
 */

const SCHEMA = 'commerce_customer_context';
const CORRECTION_MIGRATION = '20261127200756_profile-reconciliation-completion';
const ownerDirectory = fileURLToPath(new URL('../../drizzle/', import.meta.url));
const appDirectory = fileURLToPath(new URL('../../../../', import.meta.url));
const AT = '2026-11-27T10:00:00.000Z';
const HISTORY: RetailPortalPermissionCode = 'retail.history.read';
const REPEAT: RetailPortalPermissionCode = 'retail.repeat_order';
const ACTIVATION_ROLES = [
  ...CART_JOURNEY_OWNER_ROLES,
  ORDER_BUYER_PORTAL_ROLE,
  PRICING_CUSTOMER_ALTERNATIVES_PORTAL_ROLE,
  RETAIL_CUSTOMER_PORTAL_ROLE,
  PRICING_CUSTOMER_PORTAL_ROLE,
  PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE,
];
const EXTERNAL_OWNERS: readonly ReconciliationOwner[] = ['APPROVAL', 'CONNECTOR_CORRELATION'];

const externalOwnersStandIn: ProfileReconciliationOwnerVerifierService = {
  verify: ({ desiredOutcome: { owner, status } }) =>
    Effect.succeed<ProfileReconciliationOwnerVerification>({
      _tag: 'VERIFIED',
      correlationRef: `test-stand-in:${owner}`,
      durableOutcome: { evidenceRef: `test-stand-in:${owner}`, owner, status },
    }),
};

/** The real CLI over a journal prefix or the whole owner journal. */
const migrateOwnerFrom = Effect.fn('ProfileReconciliation.migrateOwner')(function* migrateOwner(
  migrations: string,
  connections: { readonly admin: string; readonly runtime: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-ccc-reconciliation-config-' });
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

type SqlValue = boolean | number | string | null | readonly string[];

const database = (connectionString: string) =>
  makeTestPgClient(connectionString).pipe(
    Effect.flatMap((client) => makeTestDatabaseFromClient(client, commerceCustomerContextRelations)),
  );

const profileRef = (tenantId: string, resourceId: string) => ({
  moduleId: 'commerce.customer-context' as const,
  resourceId,
  resourceType: 'commerce.customer-context.retail-customer-profile' as const,
  tenantId,
});
const caseRef = (tenantId: string, resourceId: string) => ({
  moduleId: 'commerce.customer-context' as const,
  resourceId,
  resourceType: 'commerce.customer-context.profile-reconciliation-case' as const,
  tenantId,
});
const partyRef = (tenantId: string, resourceId: string) => ({
  moduleId: 'party.registry' as const,
  resourceId,
  resourceType: 'party.registry.party' as const,
  tenantId,
});
const retailSubject = (tenantId: string, legalEntityId: string, partyId: string) => ({
  kind: 'RETAIL' as const,
  partyRef: partyRef(tenantId, partyId),
  sellingLegalEntityRef: {
    moduleId: 'core.identity' as const,
    resourceId: legalEntityId,
    resourceType: 'core.identity.legal-entity' as const,
    tenantId,
  },
});

it.live(
  'reconciles two Retail profiles without a deadlock, a Permission union or a revived profile',
  () =>
    Effect.scoped(
      Effect.gen(function* profileReconciliation() {
        const fs = yield* FileSystem.FileSystem;
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          mode: 'empty',
          // Core names the allowed empty-database purposes; this one already means "replay the owner journal".
          purpose: 'github-325-portal-permission-backfill',
        });
        yield* isolated.migrateCoreSchema();
        const connections = {
          admin: isolated.connections.admin.connectionString,
          runtime: isolated.connections.runtime.connectionString,
        };
        const admin = yield* database(connections.admin);
        const folders = EffectArray.sort(yield* fs.readDirectory(ownerDirectory), Order.String);
        const previousRelease = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-ccc-reconciliation-' });
        yield* Effect.forEach(
          folders.filter((folder) => folder < CORRECTION_MIGRATION),
          (folder) => fs.copy(`${ownerDirectory}${folder}`, `${previousRelease}/${folder}`),
          { discard: true },
        );
        yield* migrateOwnerFrom(previousRelease, connections);

        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: 'allowed',
            actionKeys: [
              archiveCustomerProfileAction,
              bindRetailPortalProfileAction,
              endReconciliationAddressFactsAction,
              endReconciliationPaymentTermAction,
              openProfileReconciliationAction,
              recordAddressBookReconciliationDecisionAction,
              removeSavedAddressAction,
              resolveProfileReconciliationAction,
              retireReconciliationRetailBindingsAction,
              revokeRetailPortalPermissionAction,
              revokeRetailPortalProfileBindingAction,
            ].map(({ descriptor }) => descriptor.actionKey),
            adminConnectionString: Redacted.make(connections.admin),
            allowedAudiences: ['commerce-customer-context'],
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            compositionRevision: 'a'.repeat(64),
            moduleAccess: 'configured-modules',
            moduleKeys: ['commerce.customer-context'],
            ownerRegistration: commerceCustomerContextRegistration,
            runtimeConnectionString: Redacted.make(connections.runtime),
          }),
          (resource) => resource.close().pipe(Effect.orDie),
        );
        const { legalEntityId, tenantId } = fixture;
        const operator = { ...fixture.manager, legalEntityId };
        const customer = { ...fixture.reader, legalEntityId };
        // Writing a Core role publishes the release every portal role is pinned to.
        yield* grantTestTenantRoleAccess({
          adminConnectionString: Redacted.make(connections.admin),
          holders: [
            {
              capabilityKeys: ['commerce.customer-context.profile-reconciliation.resolve'],
              principalId: operator.principalId,
            },
          ],
          legalEntityIds: [legalEntityId],
          spiceDb: yield* liveFixtureSpiceDb(fixture.permissionEnvironment),
          tenantId,
          writerConnectionString: Redacted.make(connections.runtime),
        });

        /** The transaction scope Core installs before an owner statement. */
        const installScope = sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`;
        /** One owner statement in a transaction scoped as Core scopes it. */
        const rows = <Row extends Record<string, SqlValue>>(statement: SQL) =>
          admin.transaction((transaction) =>
            transaction
              .execute(installScope, 'objects')
              .pipe(Effect.andThen(transaction.execute<Row>(statement, 'objects'))),
          );
        const scope = sql`${tenantId}::uuid, ${legalEntityId}::uuid`;
        const ensure = (partyId: string) =>
          rows<{ readonly id: string | null; readonly outcome: string }>(
            sql`select outcome, payload->'profileRef'->>'resourceId' as id
                from ${sql.identifier(SCHEMA)}.ensure_retail_profile(${scope}, ${partyId}, null, 'AUTHENTICATED', ${AT},
                  'AUTHORIZED_ONBOARDING', ${randomUUID()}::uuid, ${operator.principalId}::uuid)`,
          ).pipe(Effect.map(([row]) => row));
        const createProfile = (partyId: string) =>
          ensure(partyId).pipe(
            Effect.flatMap((row) =>
              Option.match(Option.fromNullishOr(row?.id), { onNone: () => Effect.die(row), onSome: Effect.succeed }),
            ),
          );
        const partyA = randomUUID();
        const partyB = randomUUID();
        const partyC = randomUUID();
        const partyD = randomUUID();

        // The previous release: a case somebody already opened, which still asks for the retired owner.
        const suspended = yield* createProfile(partyC);
        const duplicate = yield* createProfile(partyD);
        yield* rows(
          sql`select outcome from ${sql.identifier(SCHEMA)}.transition_profile(${scope}, ${suspended}::uuid, 'RETAIL', 'ACTIVE', 1,
                'SUSPENDED', ${AT}, 'Suspended before the collision', true, true, ${randomUUID()}::uuid,
                ${operator.principalId}::uuid)`,
        );
        const [legacyOpened] = yield* rows<{ readonly id: string }>(
          sql`select payload->'caseRef'->>'resourceId' as id
              from ${sql.identifier(SCHEMA)}.open_profile_reconciliation(${scope},
                array[${suspended}, ${duplicate}]::uuid[], 'import-collision', 'CREATE_COLLISION',
                ${JSON.stringify(retailSubject(tenantId, legalEntityId, partyC))}::jsonb,
                ${JSON.stringify({ decisionRef: 'decision-1', evidenceKind: 'AUTHORIZED_OPERATOR_DECISION', observedAt: AT, policyVersion: 'v1' })}::jsonb,
                ${AT}, 'Import collision', ${randomUUID()}::uuid, ${operator.principalId}::uuid)`,
        );
        const legacyCaseId = legacyOpened?.id ?? (yield* Effect.die('No legacy case'));
        const caseState = (caseId: string) =>
          rows<{
            readonly event_version: string;
            readonly lifecycle: string;
            readonly owners: readonly string[];
            readonly revision: number;
          }>(
            sql`select lifecycle, revision, last_processed_event_version::text as event_version,
                  array(select item->>'owner' from jsonb_array_elements(owner_outcomes) item) as owners
                from ${sql.identifier(SCHEMA)}.profile_reconciliation_cases
                where profile_reconciliation_case_id = ${caseId}::uuid`,
          ).pipe(Effect.flatMap(([row]) => (row === undefined ? Effect.die('No case') : Effect.succeed(row))));
        expect((yield* caseState(legacyCaseId)).owners).toContain('CURRENCY_PREFERENCE');

        yield* migrateOwnerFrom(ownerDirectory, connections);
        expect(yield* caseState(legacyCaseId)).toMatchObject({
          lifecycle: 'OPEN',
          owners: [...RECONCILIATION_REQUIRED_OWNERS],
          revision: 1,
        });

        const overlay = commerceCustomerContextOwnerAuthorizationOverlayLive.pipe(Layer.provide(ContextAccessLive));
        const ownerResolvers = Layer.mergeAll(
          partyRegistryGuestResolverFactoryLive,
          partyRegistryRetailPartyResolverFactoryLive,
          profileCounterpartyRoleEligibilityResolverFactoryLive,
          profileReactivationEligibilityEvaluatorFactoryLive.pipe(
            Layer.provide(profileReconfirmationPolicyUnavailableLive),
          ),
        );
        /** A fresh runtime over the same durable state, as after a restart. */
        const start = Layer.build(Layer.mergeAll(fixture.layer.pipe(Layer.provide(overlay)), ownerResolvers));
        let context = yield* start;

        const invocation = (principal: typeof operator, idempotencyKey: string = randomUUID()) => ({
          principal,
          transport: { correlationId: randomUUID(), idempotencyKey, targetModuleKey: 'commerce.customer-context' },
        });
        const bindingPayload = (
          profileId: string,
          principal: typeof operator,
          expected: { readonly revision: number | null; readonly state: 'ACTIVE' | null },
        ) => ({
          effectiveAt: AT,
          enrollmentEvidenceRef: 'reconciliation-proof',
          expectedRevision: expected.revision,
          expectedState: expected.state,
          principalRef: {
            moduleId: 'core.identity' as const,
            resourceId: principal.principalId,
            resourceType: 'core.identity.principal' as const,
            tenantId,
          },
          profileRef: profileRef(tenantId, profileId),
          reason: 'Reconciliation proof binding',
          sellingLegalEntityRef: retailSubject(tenantId, legalEntityId, partyA).sellingLegalEntityRef,
        });
        const bind = (profileId: string, principal: typeof operator) =>
          Context.get(context, ActionRuntime)
            .runAction({
              ...invocation(principal),
              payload: bindingPayload(profileId, principal, { revision: null, state: null }),
              registration: bindRetailPortalProfileAction,
            })
            .pipe(
              Effect.provideContext(context),
              Effect.map(({ bindingRef }) => bindingRef),
            );

        const savedAddressRef = (resourceId: string) => ({
          moduleId: 'commerce.customer-context' as const,
          resourceId,
          resourceType: 'commerce.customer-context.saved-address' as const,
          tenantId,
        });
        const survivor = yield* createProfile(partyA);
        const loser = yield* createProfile(partyB);
        // The same person holds the same roles twice. Only the assignment IDs distinguish the two activations.
        const activeAssignmentIds = admin
          .execute<{ readonly id: string }>(
            sql`select incarnation_id::text as id from core.access_assignments
                where tenant_id = ${tenantId}::uuid and status = 'active'
                  and principal_id in (${customer.principalId}::uuid, ${operator.principalId}::uuid)
                order by incarnation_id`,
            'objects',
          )
          .pipe(Effect.map((assignments) => assignments.map(({ id }) => id)));
        const existingAssignments = yield* activeAssignmentIds;
        const accessTenantId = TenantIdSchema.make(tenantId);
        const scopeId = legalEntityScopeId(accessTenantId, LegalEntityIdSchema.make(legalEntityId));
        const bindingAssignments = (bindingId: string, principalId: string) => {
          const activation = retailPortalBindingActivationSource(bindingId, 1);
          return ACTIVATION_ROLES.map(({ key }) =>
            accessPortalAssignmentId({
              principalId,
              roleId: accessPortalRoleId(accessTenantId, key),
              scopeId,
              source:
                key === PRICING_CUSTOMER_ALTERNATIVES_PORTAL_ROLE.key
                  ? `${activation}:retail.profile.read:1`
                  : activation,
              tenantId: accessTenantId,
            }),
          );
        };
        // One person holds both profiles; another holds only the one that will lose.
        const survivorBinding = yield* bind(survivor, customer);
        const loserBinding = yield* bind(loser, customer);
        const loserOnlyBinding = yield* bind(loser, operator);
        const retainedAssignments = EffectArray.sort(
          [...existingAssignments, ...bindingAssignments(survivorBinding.resourceId, customer.principalId)],
          Order.String,
        );
        const assignmentsBefore = EffectArray.sort(
          [
            ...retainedAssignments,
            ...bindingAssignments(loserBinding.resourceId, customer.principalId),
            ...bindingAssignments(loserOnlyBinding.resourceId, operator.principalId),
          ],
          Order.String,
        );
        yield* Context.get(context, ActionRuntime)
          .runAction({
            ...invocation(operator),
            payload: {
              bindingRef: survivorBinding,
              expectedBindingRevision: 1,
              expectedGrantRevision: 1,
              permissionCode: HISTORY,
              reason: 'Withdrawn from the surviving profile',
            },
            registration: revokeRetailPortalPermissionAction,
          })
          .pipe(Effect.provideContext(context));
        yield* Context.get(context, ActionRuntime)
          .runAction({
            ...invocation(operator),
            payload: {
              bindingRef: loserOnlyBinding,
              expectedBindingRevision: 1,
              expectedGrantRevision: 1,
              permissionCode: REPEAT,
              reason: 'Withdrawn from the losing profile',
            },
            registration: revokeRetailPortalPermissionAction,
          })
          .pipe(Effect.provideContext(context));
        const addAddress = (profileId: string) =>
          rows<{ readonly saved_address_id: string }>(
            sql`select saved_address_id from ${sql.identifier(SCHEMA)}.add_saved_address(${scope}, ${profileId}, 'RETAIL', null,
                  'COMMERCE_ONLY', 'Home', array['DELIVERY'], null, null, null,
                  '{"addressLine1":"Dlouha 1","city":"Praha","postalCode":"11000","countryCode":"CZ"}'::jsonb,
                  'Added by the proof', ${operator.principalId}::uuid, ${randomUUID()}::uuid, null, null, null)`,
          ).pipe(
            Effect.flatMap(([row]) =>
              row === undefined ? Effect.die('No address was added') : Effect.succeed(row.saved_address_id),
            ),
          );
        const loserAddress = yield* addAddress(loser);
        yield* rows(
          sql`select outcome from ${sql.identifier(SCHEMA)}.change_address_default(${scope}, ${loser}, 'RETAIL', null,
                'SET', 'DELIVERY', ${loserAddress}, 0, 'Default of the losing profile', ${operator.principalId}::uuid,
                ${randomUUID()}::uuid)`,
        );
        const survivorAddress = yield* addAddress(survivor);

        const allows = (profileId: string, requiredPermission: RetailPortalPermissionCode, principal = customer) =>
          Context.get(context, ReadRuntime)
            .runRead({
              input: Schema.decodeUnknownSync(RetailAccessDecisionRequestSchema)({
                profileRef: profileRef(tenantId, profileId),
                requiredPermission,
              }),
              principal,
              registration: retailAccessDecisionRead,
              transport: { correlationId: randomUUID() },
            })
            .pipe(
              Effect.map(({ decision }) => decision.allowed),
              Effect.catchTag('ReadPermissionDenied', () => Effect.succeed(false)),
              Effect.provideContext(context),
            );
        const allowedCodes = (profileId: string, principal = customer) =>
          Effect.filter(RETAIL_PORTAL_SELF_SERVICE_BASELINE, (code) => allows(profileId, code, principal), {
            concurrency: 1,
          });
        const grantLedger = rows(
          sql`select retail_portal_profile_binding_id::text, binding_revision, permission_code, revision, transition
              from ${sql.identifier(SCHEMA)}.retail_portal_permission_grant_transitions
              where tenant_id = ${tenantId}::uuid order by 1, 2, 3, 4`,
        );
        const bindings = rows(
          sql`select retail_portal_profile_binding_id::text as id, retail_customer_profile_id::text as profile,
                lifecycle, revision
              from ${sql.identifier(SCHEMA)}.retail_portal_profile_bindings
              where tenant_id = ${tenantId}::uuid`,
        );
        const profiles = rows(
          sql`select customer_profile_id::text as id, lifecycle
              from ${sql.identifier(SCHEMA)}.customer_profiles where tenant_id = ${tenantId}::uuid`,
        );

        const runtimeClient = yield* makeTestPgClient(connections.runtime);
        const runtime = yield* makeTestDatabaseFromClient(runtimeClient, commerceCustomerContextRelations);
        const observeMerge = (eventVersion: bigint, domainEventId: string, messageId: string) =>
          runtime.transaction((transaction) =>
            transaction.execute(installScope, 'objects').pipe(
              Effect.andThen(
                reconcilePartyMergePersistenceForTransaction().observe(
                  {
                    completionPublisher: { publish: () => Effect.die('Observing a merge publishes no completion') },
                    legalEntityId,
                    routineInvoker: scopedRoutineInvokerFromTransaction(
                      (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
                      { legalEntityId, tenantId },
                    ),
                    tenantId,
                  },
                  {
                    absorbedPartyRefs: [partyRef(tenantId, partyB)],
                    actorPrincipalId: operator.principalId,
                    domainEventId,
                    eventVersion,
                    initialOwnerOutcomes: RECONCILIATION_REQUIRED_OWNERS.map((owner) => ({
                      owner,
                      status: 'PENDING' as const,
                    })),
                    legalEntityId,
                    mergeId: 'merge-a-b',
                    messageId,
                    occurredAt: AT,
                    policyVersion: 'party-merge.v1',
                    survivorPartyRef: partyRef(tenantId, partyA),
                    tenantId,
                  },
                ),
              ),
            ),
          );

        // Finite periods on the losing profile, one of each already scheduled to end earlier than it was granted.
        const createGroup = (code: string) =>
          rows<{ readonly id: string }>(
            sql`select group_json->'groupRef'->>'resourceId' as id
                from ${sql.identifier(SCHEMA)}.create_customer_group(${scope}, ${code}, ${`test.${code.toLowerCase().replaceAll('_', '-')}`},
                  'Finite', ${`Criteria of ${code}`}, ${code}, ${`Purpose of ${code}`}, 'Created by the proof', clock_timestamp(),
                  ${operator.principalId}::uuid, ${randomUUID()}::uuid)`,
          ).pipe(Effect.flatMap(([row]) => (row === undefined ? Effect.die('No Group') : Effect.succeed(row.id))));
        const assignMembership = (groupId: string) =>
          rows<{ readonly id: string }>(
            sql`select membership_json->'membershipRef'->>'resourceId' as id
                from ${sql.identifier(SCHEMA)}.assign_customer_group_membership(${scope}, ${groupId}::uuid, ${loser}::uuid,
                  'RETAIL', '2028-01-01T00:00:00Z', '2028-12-31T00:00:00Z', 'Finite membership', clock_timestamp(),
                  ${operator.principalId}::uuid, ${randomUUID()}::uuid)`,
          ).pipe(Effect.flatMap(([row]) => (row === undefined ? Effect.die('No membership') : Effect.succeed(row.id))));
        const removeMembership = (groupId: string, membershipId: string, effectiveAt: string) =>
          rows<{ readonly outcome: string }>(
            sql`select outcome from ${sql.identifier(SCHEMA)}.remove_customer_group_membership(${scope},
                  ${membershipId}::uuid, ${groupId}::uuid, ${loser}::uuid, 'RETAIL', ${effectiveAt}, 'Ended by the proof',
                  clock_timestamp(), ${operator.principalId}::uuid, ${randomUUID()}::uuid)`,
          );
        const assignPriceGroup = (effectiveFrom: string, effectiveTo: string) =>
          rows<{ readonly id: string }>(
            sql`select assignment_id as id from ${sql.identifier(SCHEMA)}.assign_price_group(${scope}, ${loser}, 'RETAIL',
                  null, 'pricing.catalog', 'pricing.catalog.price-group', ${randomUUID()}, 1,
                  'commerce.customer-price-group-assignment.v1', 1, 1, ${effectiveFrom}, ${effectiveTo}, 1,
                  'Finite assignment', clock_timestamp(), ${operator.principalId}::uuid, ${randomUUID()}::uuid)`,
          ).pipe(Effect.flatMap(([row]) => (row === undefined ? Effect.die('No assignment') : Effect.succeed(row.id))));
        const removePriceGroup = (assignmentId: string, effectiveAt: string, expectedRevision: number) =>
          rows<{ readonly outcome: string }>(
            sql`select outcome from ${sql.identifier(SCHEMA)}.remove_price_group_assignment(${scope}, ${loser}, 'RETAIL',
                  null, ${assignmentId}, ${effectiveAt}, ${expectedRevision}, 'Ended by the proof', clock_timestamp(),
                  ${operator.principalId}::uuid, ${randomUUID()}::uuid)`,
          );
        const finiteGroup = yield* createGroup('RECONCILIATION_FINITE');
        const scheduledGroup = yield* createGroup('RECONCILIATION_SCHEDULED');
        const finiteMembership = yield* assignMembership(finiteGroup);
        const scheduledMembership = yield* assignMembership(scheduledGroup);
        const finitePrice = yield* assignPriceGroup('2028-01-01T00:00:00Z', '2028-03-01T00:00:00Z');
        const scheduledPrice = yield* assignPriceGroup('2028-06-01T00:00:00Z', '2028-12-31T00:00:00Z');
        const scheduledEnd = '2028-09-01T00:00:00.000Z';
        expect(yield* removeMembership(scheduledGroup, scheduledMembership, scheduledEnd)).toStrictEqual([
          { outcome: 'REMOVED' },
        ]);
        expect(yield* removePriceGroup(scheduledPrice, scheduledEnd, 1)).toStrictEqual([{ outcome: 'REMOVED' }]);

        const baselineWithoutHistory = RETAIL_PORTAL_SELF_SERVICE_BASELINE.filter((code) => code !== HISTORY);
        expect(yield* allowedCodes(survivor)).toStrictEqual(baselineWithoutHistory);
        expect(yield* allowedCodes(loser)).toStrictEqual([...RETAIL_PORTAL_SELF_SERVICE_BASELINE]);
        const grantsBefore = yield* grantLedger;
        expect(yield* activeAssignmentIds).toStrictEqual(assignmentsBefore);

        const eventId = randomUUID();
        const messageId = randomUUID();
        const observed = yield* observeMerge(1n, eventId, messageId);
        expect(observed.outcome).toBe('RECONCILIATIONS_OBSERVED');
        const [mergeCase] = yield* rows<{ readonly id: string }>(
          sql`select profile_reconciliation_case_id::text as id from ${sql.identifier(SCHEMA)}.profile_reconciliation_cases
              where tenant_id = ${tenantId}::uuid and merge_resource_id = 'merge-a-b'`,
        );
        const caseId = mergeCase?.id ?? (yield* Effect.die('The merge opened no case'));
        expect((yield* caseState(caseId)).owners).toStrictEqual([...RECONCILIATION_REQUIRED_OWNERS]);
        expect((yield* observeMerge(1n, eventId, messageId)).outcome).toBe('DUPLICATE');

        // While the case is open nothing is guessed, and ordinary writes stay refused.
        expect(yield* allowedCodes(survivor)).toStrictEqual([]);
        expect(yield* allowedCodes(loser)).toStrictEqual([]);
        expect(
          yield* Effect.flip(
            Context.get(context, ActionRuntime)
              .runAction({
                ...invocation(operator),
                payload: {
                  effectiveAt: AT,
                  expectedRevision: 1,
                  expectedState: 'ACTIVE',
                  profileRef: { ...profileRef(tenantId, loser), kind: 'RETAIL' },
                  reason: 'Outside the case',
                },
                registration: archiveCustomerProfileAction,
              })
              .pipe(Effect.provideContext(context)),
          ),
        ).toMatchObject({ code: 'PROFILE_RECONCILIATION_REQUIRED' });
        expect(
          yield* Effect.flip(
            Context.get(context, ActionRuntime)
              .runAction({
                ...invocation(customer),
                payload: bindingPayload(loser, customer, { revision: 1, state: 'ACTIVE' }),
                registration: revokeRetailPortalProfileBindingAction,
              })
              .pipe(Effect.provideContext(context)),
          ),
        ).toMatchObject({ code: 'CURRENT_STATE_CONFLICT' });

        const resolve = Effect.fnUntraced(function* resolve(input: {
          readonly addressBook: 'NOT_APPLICABLE' | 'RESOLVED';
          readonly caseId: string;
          readonly external: ProfileReconciliationOwnerVerifierService;
          readonly idempotencyKey?: string;
          readonly replayOf?: { readonly event_version: string; readonly revision: number };
          readonly resultingState?: 'ACTIVE' | 'SUSPENDED';
          readonly retailBinding: 'NOT_APPLICABLE' | 'RESOLVED';
          readonly survivorId: string;
        }) {
          const current = input.replayOf ?? (yield* caseState(input.caseId));
          return yield* Context.get(context, ActionRuntime)
            .runAction({
              ...invocation(operator, input.idempotencyKey),
              payload: {
                caseRef: caseRef(tenantId, input.caseId),
                effectiveAt: AT,
                expectedEventVersion: current.event_version,
                expectedRevision: current.revision,
                ownerOutcomes: RECONCILIATION_REQUIRED_OWNERS.map((owner) => {
                  let status: 'NOT_APPLICABLE' | 'RESOLVED' = 'NOT_APPLICABLE';
                  if (owner === 'PROFILE_LIFECYCLE') {
                    status = 'RESOLVED';
                  } else if (owner === 'RETAIL_PORTAL_BINDING') {
                    status = input.retailBinding;
                  } else if (owner === 'ADDRESS_BOOK') {
                    status = input.addressBook;
                  }
                  return { owner, status };
                }),
                reason: 'One canonical Retail profile',
                resultingState: input.resultingState ?? 'ACTIVE',
                survivorProfileRef: { ...profileRef(tenantId, input.survivorId), kind: 'RETAIL' },
              },
              registration: resolveProfileReconciliationAction,
            })
            .pipe(
              Effect.provideContext(context),
              Effect.provideService(ProfileReconciliationOwnerVerifier, input.external),
            );
        });
        const mergeResolution = {
          addressBook: 'RESOLVED',
          caseId,
          retailBinding: 'RESOLVED',
          survivorId: survivor,
        } as const;
        const retire = (
          dispositions: readonly { readonly bindingId: string; readonly expectedRevision: number }[],
          survivorId = survivor,
        ) =>
          Effect.gen(function* retireBindings() {
            const current = yield* caseState(caseId);
            return yield* Context.get(context, ActionRuntime)
              .runAction({
                ...invocation(operator),
                payload: {
                  caseRef: caseRef(tenantId, caseId),
                  dispositions: dispositions.map(({ bindingId, expectedRevision }) => ({
                    bindingRef: { ...loserBinding, resourceId: bindingId },
                    expectedRevision,
                  })),
                  effectiveAt: AT,
                  expectedEventVersion: current.event_version,
                  expectedRevision: current.revision,
                  reason: 'Bindings of the retiring profile',
                  survivorProfileRef: { ...profileRef(tenantId, survivorId), kind: 'RETAIL' },
                },
                registration: retireReconciliationRetailBindingsAction,
              })
              .pipe(Effect.provideContext(context));
          });
        // Only the profile of the canonical Party survives, so no call can name the other one and revoke its side.
        const opposite = [{ bindingId: survivorBinding.resourceId, expectedRevision: 1 }];
        expect(yield* Effect.flip(retire(opposite, loser))).toMatchObject({ code: 'CURRENT_STATE_CONFLICT' });

        const profilesBefore = yield* profiles;
        const bindingsBefore = yield* bindings;

        // The deployed composition: every local owner is proven, the two external ones keep the case open.
        const partial = yield* resolve({ ...mergeResolution, external: profileReconciliationOwnerVerifierUnavailable });
        expect(partial).toMatchObject({
          conflictingOwners: ['ADDRESS_BOOK', 'RETAIL_PORTAL_BINDING'],
          outcome: 'RECONCILIATION_PROGRESS_RECORDED',
          state: 'OPEN',
          unavailableOwners: [...EXTERNAL_OWNERS],
        });
        const blockingBinding = (bindingId: string) => ({
          fact: 'RETAIL_PORTAL_BINDING',
          factId: bindingId,
          owner: 'RETAIL_PORTAL_BINDING',
          profileId: loser,
          revision: 1,
        });
        const finiteFact = (
          owner: 'CUSTOMER_GROUP_MEMBERSHIP' | 'PRICE_GROUP_ASSIGNMENT',
          factId: string,
          revision: number,
        ) => ({
          fact: owner,
          factId,
          owner,
          profileId: loser,
          revision,
        });
        const blockingFacts = 'blockingFacts' in partial ? (partial.blockingFacts ?? []) : [];
        const addressFacts = blockingFacts.filter(({ owner }) => owner === 'ADDRESS_BOOK');
        expect(addressFacts).toMatchObject([
          { fact: 'ADDRESS_DEFAULT', profileId: loser },
          { fact: 'SAVED_ADDRESS', factId: loserAddress, profileId: loser, revision: 1 },
        ]);
        expect(blockingFacts).toHaveLength(8);
        expect(blockingFacts).toStrictEqual(
          expect.arrayContaining([
            blockingBinding(loserBinding.resourceId),
            blockingBinding(loserOnlyBinding.resourceId),
            finiteFact('CUSTOMER_GROUP_MEMBERSHIP', finiteMembership, 1),
            finiteFact('CUSTOMER_GROUP_MEMBERSHIP', scheduledMembership, 2),
            finiteFact('PRICE_GROUP_ASSIGNMENT', finitePrice, 1),
            finiteFact('PRICE_GROUP_ASSIGNMENT', scheduledPrice, 2),
          ]),
        );
        // The ordinary removals end each of them during the case, including one already scheduled to end later.
        expect([
          ...(yield* removeMembership(finiteGroup, finiteMembership, AT)),
          ...(yield* removeMembership(scheduledGroup, scheduledMembership, AT)),
          ...(yield* removePriceGroup(finitePrice, '2028-01-01T00:00:00.000Z', 1)),
          ...(yield* removePriceGroup(scheduledPrice, '2028-06-01T00:00:00.000Z', 2)),
        ]).toStrictEqual(Array.from({ length: 4 }, () => ({ outcome: 'REMOVED' })));
        expect(yield* profiles).toStrictEqual(profilesBefore);
        expect(yield* bindings).toStrictEqual(bindingsBefore);
        expect(yield* allowedCodes(survivor)).toStrictEqual([]);

        // Another person's binding is revoked only by an explicit disposition of exactly the retiring set.
        const exact = [
          { bindingId: loserBinding.resourceId, expectedRevision: 1 },
          { bindingId: loserOnlyBinding.resourceId, expectedRevision: 1 },
        ];
        const mismatches = [
          exact.slice(0, 1),
          [...exact.slice(0, 1), { bindingId: loserOnlyBinding.resourceId, expectedRevision: 2 }],
          [...exact, { bindingId: survivorBinding.resourceId, expectedRevision: 1 }],
        ];
        yield* Effect.forEach(
          mismatches,
          (dispositions) =>
            Effect.flip(retire(dispositions)).pipe(
              Effect.map((failure) => expect(failure).toMatchObject({ code: 'CURRENT_STATE_CONFLICT' })),
            ),
          { concurrency: 1, discard: true },
        );
        expect(yield* bindings).toStrictEqual(bindingsBefore);
        expect(yield* activeAssignmentIds).toStrictEqual(assignmentsBefore);
        expect(yield* retire(exact)).toMatchObject({ outcome: 'RECONCILIATION_RETAIL_BINDINGS_RETIRED' });
        expect(yield* activeAssignmentIds).toStrictEqual(retainedAssignments);
        const retiredIds = EffectArray.sort([loserBinding.resourceId, loserOnlyBinding.resourceId], Order.String);
        const evidence = yield* admin.execute<{
          readonly events: string;
          readonly lookups: string;
          readonly messages: string;
        }>(
          sql`select
                (select string_agg(subject_resource_id, ',' order by subject_resource_id) from core.domain_events
                  where tenant_id = ${tenantId}::uuid
                    and event_type = 'commerce.customer-context.retail-portal-profile-binding-revoked.v1') as events,
                (select string_agg(event.subject_resource_id, ',' order by event.subject_resource_id)
                   from core.outbox_messages message
                   join core.domain_events event using (tenant_id, domain_event_id)
                  where message.tenant_id = ${tenantId}::uuid
                    and event.event_type = 'commerce.customer-context.retail-portal-profile-binding-revoked.v1') as messages,
                (select string_agg(distinct target_resource_id, ',' order by target_resource_id)
                   from core.data_access_events
                  where tenant_id = ${tenantId}::uuid and query_hash like 'reconciliation-retail-binding-retire:%') as lookups`,
          'objects',
        );
        expect(evidence).toStrictEqual([
          { events: retiredIds.join(','), lookups: retiredIds.join(','), messages: retiredIds.join(',') },
        ]);

        // The ordinary removal needs the person's own capability, which no binding resolves during the case; ending the
        // retiring profile's address facts is a staff step bound to the case, its survivor and the exact facts.
        const removeOrdinarily = Context.get(context, ActionRuntime)
          .runAction({
            ...invocation(operator),
            payload: {
              expectedRevision: 1,
              profile: { kind: 'RETAIL', profileRef: profileRef(tenantId, loser) },
              reason: 'Outside the case',
              savedAddressRef: savedAddressRef(loserAddress),
            },
            registration: removeSavedAddressAction,
          })
          .pipe(Effect.provideContext(context));
        expect(yield* Effect.flip(removeOrdinarily)).toMatchObject({ code: 'action_permission_denied' });
        const endAddressFacts = (
          facts: Iterable<{ readonly fact: string; readonly factId: string; readonly revision: number }>,
          named: { readonly losingId?: string; readonly survivorId?: string } = {},
        ) =>
          Effect.gen(function* endAddressFactsInCase() {
            const current = yield* caseState(caseId);
            const all = [...facts];
            return yield* Context.get(context, ActionRuntime)
              .runAction({
                ...invocation(operator),
                payload: {
                  addresses: all
                    .filter(({ fact }) => fact === 'SAVED_ADDRESS')
                    .map(({ factId, revision }) => ({
                      expectedRevision: revision,
                      savedAddressRef: savedAddressRef(factId),
                    })),
                  caseRef: caseRef(tenantId, caseId),
                  defaults: all
                    .filter(({ fact }) => fact === 'ADDRESS_DEFAULT')
                    .map(({ factId, revision }) => ({ addressDefaultId: factId, expectedRevision: revision })),
                  expectedEventVersion: current.event_version,
                  expectedRevision: current.revision,
                  losingProfileRef: { ...profileRef(tenantId, named.losingId ?? loser), kind: 'RETAIL' },
                  reason: 'Address facts of the retiring profile',
                  survivorProfileRef: { ...profileRef(tenantId, named.survivorId ?? survivor), kind: 'RETAIL' },
                },
                registration: endReconciliationAddressFactsAction,
              })
              .pipe(Effect.provideContext(context));
          });
        const refusedAddressEndings = [
          endAddressFacts([{ fact: 'SAVED_ADDRESS', factId: survivorAddress, revision: 1 }], {
            losingId: survivor,
            survivorId: loser,
          }),
          endAddressFacts([{ fact: 'SAVED_ADDRESS', factId: survivorAddress, revision: 1 }], { losingId: survivor }),
          endAddressFacts(addressFacts.filter(({ fact }) => fact === 'SAVED_ADDRESS')),
          endAddressFacts(addressFacts.filter(({ fact }) => fact === 'ADDRESS_DEFAULT')),
          endAddressFacts(addressFacts.map((fact) => ({ ...fact, revision: fact.revision + 1 }))),
        ];
        yield* Effect.forEach(
          refusedAddressEndings,
          (ending) =>
            Effect.flip(ending).pipe(
              Effect.map((failure) => expect(failure).toMatchObject({ code: 'CURRENT_STATE_CONFLICT' })),
            ),
          { concurrency: 1, discard: true },
        );
        expect(yield* endAddressFacts(addressFacts)).toMatchObject({
          outcome: 'RECONCILIATION_ADDRESS_FACTS_ENDED',
          removedAddresses: [{ revision: 2, savedAddressRef: savedAddressRef(loserAddress) }],
        });
        expect(
          yield* admin.execute<{ readonly events: string; readonly messages: string }>(
            sql`select string_agg(event.subject_resource_id, ',') as events,
                  string_agg(message_event.subject_resource_id, ',') as messages
                from core.domain_events event
                join core.outbox_messages message using (tenant_id, domain_event_id)
                join core.domain_events message_event using (tenant_id, domain_event_id)
                where event.tenant_id = ${tenantId}::uuid
                  and event.event_type = 'commerce.customer-context.saved-address-removed.v1'`,
            'objects',
          ),
        ).toStrictEqual([{ events: loserAddress, messages: loserAddress }]);

        // Removed address facts need their own explicit decision.
        const decideAddresses = Effect.gen(function* decide() {
          const current = yield* caseState(caseId);
          return yield* Context.get(context, ActionRuntime)
            .runAction({
              ...invocation(operator),
              payload: {
                caseRef: caseRef(tenantId, caseId),
                decision: 'LEAVE_RETIRED_ADDRESS_FACTS_ON_LOSING_PROFILES',
                effectiveAt: AT,
                expectedEventVersion: current.event_version,
                expectedRevision: current.revision,
                reason: 'The removed address stays with the retired profile',
                resultingState: 'ACTIVE',
                survivorProfileRef: { ...profileRef(tenantId, survivor), kind: 'RETAIL' },
              },
              registration: recordAddressBookReconciliationDecisionAction,
            })
            .pipe(Effect.provideContext(context));
        });
        expect(yield* decideAddresses).toMatchObject({ outcome: 'ADDRESS_BOOK_DECISION_RECORDED' });
        expect(
          yield* resolve({ ...mergeResolution, external: profileReconciliationOwnerVerifierUnavailable }),
        ).toMatchObject({
          conflictingOwners: [],
          outcome: 'RECONCILIATION_PROGRESS_RECORDED',
          unavailableOwners: [...EXTERNAL_OWNERS],
        });

        // A write accepted after its owner receipt must not be stranded on the profile being retired.
        const added = yield* addAddress(loser);
        const stranded = yield* resolve({ ...mergeResolution, external: externalOwnersStandIn });
        expect(stranded).toMatchObject({
          blockingFacts: [
            { fact: 'SAVED_ADDRESS', factId: added, owner: 'ADDRESS_BOOK', profileId: loser, revision: 1 },
          ],
          outcome: 'RECONCILIATION_PROGRESS_RECORDED',
          state: 'READY_TO_COMPLETE',
        });
        expect((yield* caseState(caseId)).lifecycle).toBe('READY_TO_COMPLETE');
        expect(yield* profiles).toStrictEqual(profilesBefore);
        yield* endAddressFacts([{ fact: 'SAVED_ADDRESS', factId: added, revision: 1 }]);

        context = yield* start;
        const completion = {
          ...mergeResolution,
          external: externalOwnersStandIn,
          idempotencyKey: randomUUID(),
          replayOf: yield* caseState(caseId),
        };
        const completed = yield* resolve(completion);
        expect(completed).toStrictEqual({
          caseRef: caseRef(tenantId, caseId),
          outcome: 'RECONCILIATION_RESOLVED',
          revision: completed.revision,
          state: 'COMPLETED',
          survivorProfileRef: { ...profileRef(tenantId, survivor), kind: 'RETAIL' },
        });

        // The same ResourceRefs, one Current profile, a durable alias.
        expect(yield* profiles).toStrictEqual(
          expect.arrayContaining([
            { id: survivor, lifecycle: 'ACTIVE' },
            { id: loser, lifecycle: 'ARCHIVED' },
          ]),
        );
        expect(
          yield* rows(
            sql`select alias_profile_id::text as alias, canonical_profile_id::text as canonical
                from ${sql.identifier(SCHEMA)}.customer_profile_aliases where tenant_id = ${tenantId}::uuid`,
          ),
        ).toStrictEqual([{ alias: loser, canonical: survivor }]);

        // No binding moved and no Permission was added, restored or rewritten.
        expect(yield* bindings).toStrictEqual(
          expect.arrayContaining([
            { id: survivorBinding.resourceId, lifecycle: 'ACTIVE', profile: survivor, revision: 1 },
            { id: loserBinding.resourceId, lifecycle: 'REVOKED', profile: loser, revision: 2 },
            { id: loserOnlyBinding.resourceId, lifecycle: 'REVOKED', profile: loser, revision: 2 },
          ]),
        );
        expect(yield* grantLedger).toStrictEqual(grantsBefore);
        expect(yield* allowedCodes(survivor)).toStrictEqual(baselineWithoutHistory);
        expect(yield* allowedCodes(loser)).toStrictEqual([]);
        expect(yield* activeAssignmentIds).toStrictEqual(retainedAssignments);

        // A person who comes back to the surviving profile does not get back what was withdrawn on the retired one.
        yield* bind(survivor, operator);
        expect(yield* allowedCodes(survivor, operator)).toStrictEqual(
          RETAIL_PORTAL_SELF_SERVICE_BASELINE.filter((code) => code !== REPEAT),
        );

        // Retries and a restart leave the completed case as it is.
        context = yield* start;
        expect(yield* Effect.flip(resolve(completion))).toMatchObject({ code: 'action_already_committed' });
        expect(yield* Effect.flip(resolve({ ...mergeResolution, external: externalOwnersStandIn }))).toMatchObject({
          code: 'RECONCILIATION_OUT_OF_ORDER',
        });
        expect((yield* observeMerge(1n, eventId, messageId)).outcome).toBe('DUPLICATE');
        expect((yield* observeMerge(2n, randomUUID(), randomUUID())).outcome).toBe('COMPLETED_NO_CHANGE');
        expect((yield* observeMerge(1n, randomUUID(), randomUUID())).outcome).toBe('OUT_OF_ORDER');
        expect(yield* ensure(partyA)).toStrictEqual({ id: survivor, outcome: 'PROFILE_ALREADY_EXISTS_ACTIVE' });
        expect(yield* ensure(partyB)).toStrictEqual({ id: survivor, outcome: 'PROFILE_ALREADY_EXISTS_ACTIVE' });
        expect(
          yield* rows(
            sql`select payload->'profileRef'->>'resourceId' as id
                from ${sql.identifier(SCHEMA)}.read_retail_profile_by_party(${scope}, ${partyB})`,
          ),
        ).toStrictEqual([{ id: survivor }]);
        expect(
          yield* rows(
            sql`select outcome from ${sql.identifier(SCHEMA)}.transition_profile(${scope}, ${loser}::uuid, 'RETAIL',
                  'ARCHIVED', 2, 'ACTIVE', ${AT}, 'Revive the retired profile', true, true, ${randomUUID()}::uuid,
                  ${operator.principalId}::uuid)`,
          ),
        ).toStrictEqual([{ outcome: 'INVALID_LIFECYCLE_TRANSITION' }]);
        expect(
          yield* Effect.flip(
            Context.get(context, ActionRuntime)
              .runAction({
                ...invocation(operator),
                payload: {
                  canonicalizationEvidence: {
                    decisionRef: 'decision-2',
                    evidenceKind: 'AUTHORIZED_OPERATOR_DECISION',
                    observedAt: AT,
                    policyVersion: 'v1',
                  },
                  detectedAt: AT,
                  evidenceRef: 'reopen-retired',
                  profileRefs: [survivor, loser].map((id) => ({
                    ...profileRef(tenantId, id),
                    kind: 'RETAIL' as const,
                  })),
                  reason: 'A retired profile is not a collision',
                  targetSubject: retailSubject(tenantId, legalEntityId, partyA),
                  trigger: 'CREATE_COLLISION',
                },
                registration: openProfileReconciliationAction,
              })
              .pipe(Effect.provideContext(context)),
          ),
        ).toMatchObject({ code: 'CURRENT_STATE_CONFLICT' });

        const readCase = (id: string) =>
          Context.get(context, ReadRuntime)
            .runRead({
              input: Schema.decodeUnknownSync(ProfileReconciliationReadRequestSchema)({
                reconciliationCaseRef: caseRef(tenantId, id),
              }),
              principal: operator,
              registration: profileReconciliationReadRead,
              transport: { correlationId: randomUUID() },
            })
            .pipe(Effect.provideContext(context));
        expect((yield* readCase(caseId)).completion).toStrictEqual({ complete: true, outcome: 'ALREADY_COMPLETED' });

        // The case opened by the previous release completes too, and never reactivates a suspended survivor.
        const legacyRead = yield* readCase(legacyCaseId);
        expect(legacyRead.ownerOutcomes.map(({ owner }) => owner)).toStrictEqual([...RECONCILIATION_REQUIRED_OWNERS]);
        const legacy = yield* caseState(legacyCaseId);
        expect(
          yield* rows(
            sql`select outcome from ${sql.identifier(SCHEMA)}.reconcile_profile_reconciliation_owner(${scope},
                  ${legacyCaseId}::uuid, 'PROFILE_LIFECYCLE', ${suspended}::uuid, 'ACTIVE', 'RESOLVED',
                  ${legacy.revision}, ${legacy.event_version}::bigint, ${AT}, 'Reactivate through the case',
                  ${randomUUID()}::uuid, ${operator.principalId}::uuid)`,
          ),
        ).toStrictEqual([{ outcome: 'OWNER_CONFLICT' }]);
        expect(
          yield* resolve({
            addressBook: 'NOT_APPLICABLE',
            caseId: legacyCaseId,
            external: externalOwnersStandIn,
            resultingState: 'SUSPENDED',
            retailBinding: 'NOT_APPLICABLE',
            survivorId: suspended,
          }),
        ).toMatchObject({ outcome: 'RECONCILIATION_RESOLVED', state: 'COMPLETED' });
        expect(yield* profiles).toStrictEqual(
          expect.arrayContaining([
            { id: suspended, lifecycle: 'SUSPENDED' },
            { id: duplicate, lifecycle: 'ARCHIVED' },
          ]),
        );

        // A BIND that races the opening of a case waits for it and is refused.
        const raced = yield* createProfile(randomUUID());
        const racedOther = yield* createProfile(randomUUID());
        const caseWritten = yield* Deferred.make<boolean>();
        const commit = yield* Deferred.make<boolean>();
        const openRaced = sql`select outcome from ${sql.identifier(SCHEMA)}.open_profile_reconciliation(${scope},
              array[${raced}, ${racedOther}]::uuid[], 'raced-collision', 'CREATE_COLLISION',
              ${JSON.stringify(retailSubject(tenantId, legalEntityId, partyC))}::jsonb,
              ${JSON.stringify({ decisionRef: 'decision-3', evidenceKind: 'AUTHORIZED_OPERATOR_DECISION', observedAt: AT, policyVersion: 'v1' })}::jsonb,
              ${AT}, 'Raced collision', ${randomUUID()}::uuid, ${operator.principalId}::uuid)`;
        const opening = yield* Effect.forkChild(
          admin.transaction((transaction) =>
            transaction
              .execute(installScope, 'objects')
              .pipe(
                Effect.andThen(transaction.execute(openRaced, 'objects')),
                Effect.andThen(Deferred.succeed(caseWritten, true)),
                Effect.andThen(Deferred.await(commit)),
              ),
          ),
        );
        yield* Deferred.await(caseWritten);
        const racing = yield* Effect.forkChild(Effect.flip(bind(raced, customer)));
        yield* Effect.sleep('2 seconds');
        yield* Deferred.succeed(commit, true);
        yield* Fiber.join(opening);
        expect(yield* Fiber.join(racing)).toMatchObject({ code: 'CURRENT_STATE_CONFLICT' });
        expect(yield* bindings).not.toStrictEqual(
          expect.arrayContaining([expect.objectContaining({ profile: raced })]),
        );

        // Counterparty profiles: current and future Payment Term Entitlements of a retiring profile block.
        const counterparty = (counterpartyId: string) =>
          rows<{ readonly id: string }>(
            sql`select payload->'profileRef'->>'resourceId' as id
                from ${sql.identifier(SCHEMA)}.ensure_counterparty_profile(${scope}, ${counterpartyId}, '1',
                  ${randomUUID()}, '1', ${AT}, 'AUTHORIZED_ONBOARDING', ${randomUUID()}::uuid,
                  ${operator.principalId}::uuid)`,
          ).pipe(
            Effect.flatMap(([row]) =>
              row === undefined ? Effect.die('No Counterparty profile') : Effect.succeed(row.id),
            ),
          );
        const keptCounterpartyId = randomUUID();
        const retiredCounterpartyId = randomUUID();
        const keptProfile = yield* counterparty(keptCounterpartyId);
        const retiredProfile = yield* counterparty(retiredCounterpartyId);
        const counterpartyProfileRef = (resourceId: string) => ({
          moduleId: 'commerce.customer-context' as const,
          resourceId,
          resourceType: 'commerce.customer-context.counterparty-purchasing-profile' as const,
          tenantId,
        });
        const entitlementRef = (resourceId: string) => ({
          moduleId: 'commerce.customer-context' as const,
          resourceId,
          resourceType: 'commerce.customer-context.customer-payment-term-entitlement' as const,
          tenantId,
        });
        const entitlement = (resourceId: string, effectiveFrom: string) => ({
          effectiveFrom,
          entitlementRef: entitlementRef(resourceId),
          originalEffectiveTo: null,
          paymentTermRef: {
            moduleId: 'payment.term-catalog',
            resourceId: randomUUID(),
            resourceType: 'payment.term-catalog.payment-term',
            tenantId,
          },
          semanticRevisionId: randomUUID(),
          status: 'ACTIVE',
        });
        const currentEntitlement = randomUUID();
        const futureEntitlement = randomUUID();
        const entitlements = [
          entitlement(currentEntitlement, '2026-01-01T00:00:00.000Z'),
          entitlement(futureEntitlement, '2027-06-01T00:00:00.000Z'),
        ];
        const persistTerms = (
          expectedRevision: number,
          desired: readonly object[],
          owner?: { readonly counterpartyId: string; readonly profileId: string },
        ) => {
          const { counterpartyId, profileId } = owner ?? {
            counterpartyId: retiredCounterpartyId,
            profileId: retiredProfile,
          };
          return rows<{ readonly outcome: string }>(
            sql`select outcome from ${sql.identifier(SCHEMA)}.persist_customer_payment_terms(${scope}, ${JSON.stringify(
              {
                actionInvocationId: randomUUID(),
                changed: true,
                counterpartyResourceId: counterpartyId,
                expectedRevision,
                principalId: operator.principalId,
                profileKind: 'COUNTERPARTY',
                profileResourceId: profileId,
                reason: 'Entitlements of the proof',
                state: {
                  entitlements: desired,
                  preferences: [],
                  profileRef: counterpartyProfileRef(profileId),
                  revision: expectedRevision + 1,
                },
              },
            )}::jsonb)`,
          );
        };
        expect(yield* persistTerms(1, entitlements)).toStrictEqual([{ outcome: 'APPLIED' }]);
        const keptEntitlement = randomUUID();
        const kept = { counterpartyId: keptCounterpartyId, profileId: keptProfile };
        expect(yield* persistTerms(1, [entitlement(keptEntitlement, '2026-01-01T00:00:00.000Z')], kept)).toStrictEqual([
          { outcome: 'APPLIED' },
        ]);
        yield* rows(
          sql`select outcome from ${sql.identifier(SCHEMA)}.transition_profile(${scope}, ${retiredProfile}::uuid,
                'COUNTERPARTY', 'ACTIVE', 1, 'SUSPENDED', ${AT}, 'Suspended before the collision', true, true,
                ${randomUUID()}::uuid, ${operator.principalId}::uuid)`,
        );
        const [counterpartyCase] = yield* rows<{ readonly id: string }>(
          sql`select payload->'caseRef'->>'resourceId' as id
              from ${sql.identifier(SCHEMA)}.open_profile_reconciliation(${scope},
                array[${keptProfile}, ${retiredProfile}]::uuid[], 'counterparty-collision', 'CREATE_COLLISION',
                ${JSON.stringify({
                  counterpartyRef: {
                    moduleId: 'party.registry',
                    resourceId: keptCounterpartyId,
                    resourceType: 'party.registry.counterparty',
                    tenantId,
                  },
                  kind: 'COUNTERPARTY',
                })}::jsonb,
                ${JSON.stringify({ decisionRef: 'decision-4', evidenceKind: 'AUTHORIZED_OPERATOR_DECISION', observedAt: AT, policyVersion: 'v1' })}::jsonb,
                ${AT}, 'Counterparty collision', ${randomUUID()}::uuid, ${operator.principalId}::uuid)`,
        );
        const counterpartyCaseId = counterpartyCase?.id ?? (yield* Effect.die('No Counterparty case'));
        // Nothing can be added or widened while the case is open.
        expect(
          yield* persistTerms(2, [...entitlements, entitlement(randomUUID(), '2028-01-01T00:00:00.000Z')]),
        ).toStrictEqual([{ outcome: 'PROFILE_RECONCILIATION_REQUIRED' }]);
        const resolveCounterparty = Effect.gen(function* resolveCounterpartyCase() {
          const current = yield* caseState(counterpartyCaseId);
          return yield* Context.get(context, ActionRuntime)
            .runAction({
              ...invocation(operator),
              payload: {
                caseRef: caseRef(tenantId, counterpartyCaseId),
                effectiveAt: AT,
                expectedEventVersion: current.event_version,
                expectedRevision: current.revision,
                ownerOutcomes: RECONCILIATION_REQUIRED_OWNERS.map((owner) => ({
                  owner,
                  status:
                    owner === 'PROFILE_LIFECYCLE' || owner === 'PAYMENT_TERMS'
                      ? ('RESOLVED' as const)
                      : ('NOT_APPLICABLE' as const),
                })),
                reason: 'One canonical Counterparty profile',
                resultingState: 'ACTIVE',
                survivorProfileRef: { ...counterpartyProfileRef(keptProfile), kind: 'COUNTERPARTY' },
              },
              registration: resolveProfileReconciliationAction,
            })
            .pipe(
              Effect.provideContext(context),
              Effect.provideService(ProfileReconciliationOwnerVerifier, externalOwnersStandIn),
            );
        });
        const blocked = yield* resolveCounterparty;
        expect(blocked).toMatchObject({
          conflictingOwners: ['PAYMENT_TERMS'],
          outcome: 'RECONCILIATION_PROGRESS_RECORDED',
        });
        expect(
          EffectArray.sort(
            'blockingFacts' in blocked ? (blocked.blockingFacts ?? []).map(({ factId }): string => factId) : [],
            Order.String,
          ),
        ).toStrictEqual(EffectArray.sort([currentEntitlement, futureEntitlement].map(String), Order.String));
        const endEntitlement = (
          resourceId: string,
          expectedRevision: number,
          named: {
            readonly caseId?: string;
            readonly caseRevisionOffset?: number;
            readonly ending?: { readonly counterpartyId: string; readonly profileId: string };
            readonly survivorId?: string;
          } = {},
        ) =>
          Effect.gen(function* endEntitlementInCase() {
            const current = yield* caseState(counterpartyCaseId);
            const ending = named.ending ?? { counterpartyId: retiredCounterpartyId, profileId: retiredProfile };
            return yield* Context.get(context, ActionRuntime)
              .runAction({
                ...invocation(operator),
                payload: {
                  caseRef: caseRef(tenantId, named.caseId ?? counterpartyCaseId),
                  counterpartyRef: {
                    moduleId: 'party.registry',
                    resourceId: ending.counterpartyId,
                    resourceType: 'party.registry.counterparty',
                    tenantId,
                  },
                  effectiveAt: AT,
                  entitlementRef: entitlementRef(resourceId),
                  expectedCaseRevision: current.revision + (named.caseRevisionOffset ?? 0),
                  expectedEventVersion: current.event_version,
                  expectedRevision,
                  profileRef: counterpartyProfileRef(ending.profileId),
                  reason: 'Ended during the case',
                  survivorProfileRef: {
                    ...counterpartyProfileRef(named.survivorId ?? keptProfile),
                    kind: 'COUNTERPARTY',
                  },
                },
                registration: endReconciliationPaymentTermAction,
              })
              .pipe(Effect.provideContext(context));
          });
        // The case, its revision, its survivor and the retiring profile are all checked by the writing routine.
        const refusedEndings = [
          {
            code: 'PROFILE_INELIGIBLE',
            ending: endEntitlement(keptEntitlement, 2, { ending: kept, survivorId: retiredProfile }),
          },
          { code: 'PROFILE_INELIGIBLE', ending: endEntitlement(keptEntitlement, 2, { ending: kept }) },
          { code: 'PROFILE_INELIGIBLE', ending: endEntitlement(currentEntitlement, 2, { survivorId: retiredProfile }) },
          { code: 'REVISION_CONFLICT', ending: endEntitlement(currentEntitlement, 2, { caseRevisionOffset: -1 }) },
          { code: 'REVISION_CONFLICT', ending: endEntitlement(currentEntitlement, 2, { caseId }) },
        ];
        yield* Effect.forEach(
          refusedEndings,
          ({ code, ending }) =>
            Effect.flip(ending).pipe(Effect.map((failure) => expect(failure).toMatchObject({ code }))),
          { concurrency: 1, discard: true },
        );
        yield* endEntitlement(currentEntitlement, 2);
        yield* endEntitlement(futureEntitlement, 3);
        expect(yield* resolveCounterparty).toMatchObject({ outcome: 'RECONCILIATION_RESOLVED' });
      }),
    )
      .pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)))
      .pipe(Effect.provide(UnrecordedStaffWritersLive)),
  180_000,
);
