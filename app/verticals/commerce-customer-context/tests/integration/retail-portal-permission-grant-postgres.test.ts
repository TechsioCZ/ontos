import { randomUUID } from 'node:crypto';

import {
  ActionRuntime,
  ContextAccessLive,
  defineScopedRoutine,
  loadDatabaseConnectionPair,
  OwnerAuthorizationOverlay,
  ReadRuntime,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { PRICING_CUSTOMER_ALTERNATIVES_PORTAL_ROLE } from '@app/pricing-contracts/portal-roles';
import { retailPortalBindingActivationSource } from '../../src/portal-access/portal-sources.ts';
import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { bindRetailPortalProfileAction } from '../../src/actions/bind-retail-portal-profile.action.ts';
import { recoverRetailPortalProfileBindingAction } from '../../src/actions/recover-retail-portal-profile-binding.action.ts';
import { revokeRetailPortalProfileBindingAction } from '../../src/actions/revoke-retail-portal-profile-binding.action.ts';
import { RetailPortalProfileBindingMutationPayloadSchema } from '../../shared/actions/retail-portal-profile-binding-mutation.ts';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { sql } from 'drizzle-orm';
import {
  Array as EffectArray,
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Match,
  Option,
  Order,
  Redacted,
  Schema,
  Stream,
} from 'effect';
import { expect, it } from 'effect-rstest';

import { startCommitLossRelay } from '../../../../apps/shell-super-app/tests/support/postgres-commit-loss-relay.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { GrantRetailPortalPermissionPayloadSchema } from '../../shared/actions/grant-retail-portal-permission.ts';
import { PortalAccessSubjectsRequestSchema } from '../../shared/apis/portal-access-subjects.ts';
import { RetailAccessDecisionRequestSchema } from '../../shared/apis/retail-access-decision.ts';
import { RetailConsentBindingRequestSchema } from '../../shared/apis/retail-consent-binding.ts';
import { RetailOrderHistoryRequestSchema } from '../../shared/apis/retail-order-history.ts';
import { RetailPortalPermissionStatesRequestSchema } from '../../shared/apis/retail-portal-permission-states.ts';
import type { RetailPortalPermissionStatesResponse } from '../../shared/apis/retail-portal-permission-states.ts';
import { RetailPortalProfileBindingReadRequestSchema } from '../../shared/apis/retail-portal-profile-binding-read.ts';
import {
  RETAIL_PORTAL_PERMISSION_CATALOG_REVISION,
  RETAIL_PORTAL_PERMISSION_CODES,
  RETAIL_PORTAL_SELF_SERVICE_BASELINE,
} from '../../shared/domain/profile-contracts.ts';
import type { RetailPortalPermissionCode } from '../../shared/domain/profile-contracts.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { partyRegistryGuestResolverFactoryLive } from '../../src/integrations/party-registry-guest-resolver.ts';
import { partyRegistryRetailPartyResolverFactoryLive } from '../../src/integrations/party-registry-retail-party-resolver.ts';
import {
  profileReactivationEligibilityEvaluatorFactoryLive,
  profileReconfirmationPolicyUnavailableLive,
} from '../../src/integrations/profile-reactivation-eligibility.ts';
import { profileCounterpartyRoleEligibilityResolverFactoryLive } from '../../src/profile-counterparty-role-eligibility.ts';
import { grantRetailPortalPermissionAction } from '../../src/actions/grant-retail-portal-permission.action.ts';
import { revokeRetailPortalPermissionAction } from '../../src/actions/revoke-retail-portal-permission.action.ts';
import { portalAccessSubjectsRead } from '../../src/api/portal-access-subjects.read.ts';
import { retailAccessDecisionRead } from '../../src/api/retail-access-decision.read.ts';
import { retailConsentBindingRead } from '../../src/api/retail-consent-binding.read.ts';
import { retailOrderHistoryRead } from '../../src/api/retail-order-history.read.ts';
import { retailPortalPermissionStatesRead } from '../../src/api/retail-portal-permission-states.read.ts';
import { retailPortalProfileBindingReadRead } from '../../src/api/retail-portal-profile-binding-read.read.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import type { CommerceCustomerContextTransaction } from '../../src/database/types.ts';
import {
  commerceCustomerContextOwnerAuthorizationOverlayLive,
  makeCommerceCustomerContextOwnerAuthorizationOverlay,
} from '../../src/persistence/owner-authorization-overlay.ts';
import { profilePersistenceServicesForTransaction } from '../../src/persistence/profile-persistence.ts';
import { purchaseCurrencyPortForCandidates } from '../../src/services/purchase-currency-purchase-purpose-context.ts';
import { purchasePurposeAuthorityForTransaction } from '../../src/services/purchase-purpose-context-production.ts';
import { PurchaseCurrencyResolutionRequestSchema } from '../../shared/domain/purchase-currency-resolution.ts';
import { unavailablePurchaseCurrencyDependency } from '../../shared/domain/purchase-currency-dependency.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/*
 * #325 on real PostgreSQL: the registered grant and revoke Actions, the governed reads with the owner's
 * authorization overlay, and the owner routines under the runtime role.
 */

const net = process.getBuiltinModule('node:net');

/** A loopback port nothing listens on now. */
const freeLoopbackPort = Effect.callback<number>((resume) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => {
    const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Number }))(probe.address());
    probe.close(() => resume(Effect.succeed(port)));
  });
});

const ResourceIdSchema = Schema.String.pipe(Schema.brand('ResourceId'));
const OwnerPayloadSchema = Schema.Struct({
  authorizationState: Schema.optionalKey(Schema.String),
  profileRef: Schema.optionalKey(Schema.Struct({ resourceId: ResourceIdSchema })),
});
const OwnerRowSchema = Schema.Struct({ outcome: Schema.String, payload: Schema.Unknown });
const ownerPayload = (row: typeof OwnerRowSchema.Type | undefined) =>
  Schema.decodeUnknownOption(OwnerPayloadSchema)(row?.payload).pipe(Option.getOrUndefined);
const scopedRoutine = <const Parameters extends Parameters_>(name: string, parameters: Parameters) =>
  defineScopedRoutine({
    name,
    ownerModuleKey: 'commerce.customer-context',
    parameters: [{ source: 'tenantId', type: 'uuid' }, { source: 'legalEntityId', type: 'uuid' }, ...parameters],
    resultSchema: OwnerRowSchema,
    routineKey: `test.${name.replaceAll('_', '-')}`,
    schema: 'commerce_customer_context',
  });
type Parameters_ = readonly {
  readonly nullable?: true;
  readonly source: 'input';
  readonly type: 'boolean' | 'integer' | 'jsonb' | 'text' | 'timestamptz' | 'uuid' | 'uuid[]';
}[];

const text = { source: 'input', type: 'text' } as const;
const uuid = { source: 'input', type: 'uuid' } as const;
const at = { source: 'input', type: 'timestamptz' } as const;
const ensureRetailProfile = scopedRoutine('ensure_retail_profile', [
  text,
  { ...text, nullable: true },
  text,
  at,
  text,
  uuid,
  uuid,
] as const);
const integer = { source: 'input', type: 'integer' } as const;
const bool = { source: 'input', type: 'boolean' } as const;
const transitionProfile = scopedRoutine('transition_profile', [
  uuid,
  text,
  text,
  integer,
  text,
  at,
  text,
  bool,
  bool,
  uuid,
  uuid,
] as const);
const mutatePermission = scopedRoutine('mutate_retail_portal_permission', [
  uuid,
  text,
  integer,
  { ...integer, nullable: true },
  text,
  text,
  text,
  uuid,
  uuid,
] as const);
const openReconciliation = scopedRoutine('open_profile_reconciliation', [
  { source: 'input', type: 'uuid[]' },
  text,
  text,
  { source: 'input', type: 'jsonb' },
  { source: 'input', type: 'jsonb' },
  at,
  text,
  uuid,
  uuid,
] as const);
/** What a not yet replaced deployment still calls while the new one rolls out. */
const legacyReadBinding = scopedRoutine('read_retail_portal_binding', [uuid, uuid] as const);

const statesOf = (read: RetailPortalPermissionStatesResponse, ...codes: readonly RetailPortalPermissionCode[]) =>
  codes.map((code) => {
    const found = read.permissions.find(({ permissionCode }) => permissionCode === code);
    return [code, found?.state, Option.getOrNull(found?.grantRevision ?? Option.none())];
  });

type OwnerOperation<Value, Failure> = (
  invoker: ReturnType<typeof scopedRoutineInvokerFromTransaction>,
  transaction: CommerceCustomerContextTransaction,
) => Effect.Effect<Value, Failure>;

/** One owner transaction under the runtime role, scoped as Core scopes it. */
const freshOwnerTransaction = Effect.fnUntraced(function* freshOwnerTransaction<Value, Failure>(
  runtimeClient: Effect.Success<typeof testDatabaseClients>['runtime'],
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  operation: OwnerOperation<Value, Failure>,
) {
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, commerceCustomerContextRelations);
  const run = (transaction: CommerceCustomerContextTransaction) =>
    transaction
      .execute(
        sql`select set_config('ontos.tenant_id', ${scope.tenantId}, true), set_config('ontos.legal_entity_id', ${scope.legalEntityId}, true)`,
        'objects',
      )
      .pipe(
        Effect.andThen(
          operation(
            scopedRoutineInvokerFromTransaction(
              (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
              scope,
            ),
            transaction,
          ),
        ),
      );
  return yield* runtime.transaction(run);
});

const sorted = (values: readonly string[]) => EffectArray.sort(values, Order.String);
const EFFECTIVE_AT = '2026-11-27T10:00:00.000Z';
const PURCHASE_STOREFRONT = '40000000-0000-4000-8000-000000000001';
const PURCHASE_MARKET = '50000000-0000-4000-8000-000000000001';
const labelOf = (outcome: { readonly _tag: string }): string =>
  'reason' in outcome ? [outcome._tag, String(outcome.reason)].join(':') : outcome._tag;
const HISTORY = 'retail.history.read';
const PROFILE = 'retail.profile.read';

it.live(
  'grants and revokes one Retail Portal Permission through one Binding, on the next request',
  () =>
    Effect.scoped(
      Effect.gen(function* retailPortalPermissionGrants() {
        const connections = yield* loadDatabaseConnectionPair();
        // The Actions reach PostgreSQL through a relay that changes nothing until a test arms it to lose one commit
        // acknowledgement: the database commits and Customer Context never hears of it.
        const databaseUrl = new URL(connections.runtime.connectionString);
        const relayPort = yield* freeLoopbackPort;
        const relay = yield* startCommitLossRelay(relayPort, {
          host: databaseUrl.hostname,
          port: Number(databaseUrl.port),
        });
        const relayedUrl = new URL(databaseUrl);
        relayedUrl.hostname = '127.0.0.1';
        relayedUrl.port = String(relayPort);
        const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
        const admin = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: 'allowed',
            actionKeys: [
              bindRetailPortalProfileAction.descriptor.actionKey,
              revokeRetailPortalProfileBindingAction.descriptor.actionKey,
              recoverRetailPortalProfileBindingAction.descriptor.actionKey,
              grantRetailPortalPermissionAction.descriptor.actionKey,
              revokeRetailPortalPermissionAction.descriptor.actionKey,
            ],
            adminConnectionString: Redacted.make(connections.admin.connectionString),
            allowedAudiences: ['commerce-customer-context'],
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            compositionRevision: 'a'.repeat(64),
            moduleAccess: 'configured-modules',
            moduleKeys: ['commerce.customer-context'],
            ownerRegistration: commerceCustomerContextRegistration,
            runtimeConnectionString: Redacted.make(relayedUrl.toString()),
          }),
          (resource) => resource.close().pipe(Effect.orDie),
        );
        const { legalEntityId, tenantId } = fixture;
        yield* Effect.addFinalizer(() =>
          admin
            .transaction((transaction) =>
              Effect.gen(function* removeOwnerRows() {
                yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
                for (const table of [
                  'profile_reconciliation_case_members',
                  'profile_reconciliation_cases',
                  'retail_portal_permission_grant_transitions',
                  'retail_portal_profile_binding_history',
                  'retail_portal_profile_bindings',
                  'customer_profile_lifecycle_history',
                  'retail_customer_profiles',
                  'customer_profiles',
                ]) {
                  yield* transaction.execute(
                    sql`delete from commerce_customer_context.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid`,
                  );
                }
              }),
            )
            .pipe(Effect.orDie),
        );

        const overlay = commerceCustomerContextOwnerAuthorizationOverlayLive.pipe(Layer.provide(ContextAccessLive));
        // The deployed owner resolvers; none of them is consulted by a Retail permission read or transition.
        const ownerResolvers = Layer.mergeAll(
          partyRegistryGuestResolverFactoryLive,
          partyRegistryRetailPartyResolverFactoryLive,
          profileCounterpartyRoleEligibilityResolverFactoryLive,
          profileReactivationEligibilityEvaluatorFactoryLive.pipe(
            Layer.provide(profileReconfirmationPolicyUnavailableLive),
          ),
        );
        const context = yield* Layer.build(Layer.mergeAll(fixture.layer.pipe(Layer.provide(overlay)), ownerResolvers));
        const actions = Context.get(context, ActionRuntime);
        const reads = Context.get(context, ReadRuntime);
        const administrator = { ...fixture.manager, legalEntityId };
        const customer = { ...fixture.reader, legalEntityId };
        // Publish the catalog release for portal roles using the administrator's existing grant capability.
        yield* grantTestTenantRoleAccess({
          ...(yield* environmentTestAccessTarget),
          holders: [
            {
              capabilityKeys: ['commerce.customer-context.retail-portal-permission.grant'],
              principalId: administrator.principalId,
            },
          ],
          legalEntityIds: [legalEntityId],
          tenantId,
        });
        const bindingInvocation = (
          profileId: string,
          expectedState: 'ACTIVE' | 'REVOKED' | null,
          expectedRevision: number | null,
        ) => ({
          payload: Schema.decodeUnknownSync(RetailPortalProfileBindingMutationPayloadSchema)({
            effectiveAt: EFFECTIVE_AT,
            enrollmentEvidenceRef: 'retail-permission-enrollment',
            expectedRevision,
            expectedState,
            principalRef: {
              moduleId: 'core.identity',
              resourceId: customer.principalId,
              resourceType: 'core.identity.principal',
              tenantId,
            },
            profileRef: {
              moduleId: 'commerce.customer-context',
              resourceId: profileId,
              resourceType: 'commerce.customer-context.retail-customer-profile',
              tenantId,
            },
            reason: 'PostgreSQL permission grant proof',
            sellingLegalEntityRef: {
              moduleId: 'core.identity',
              resourceId: legalEntityId,
              resourceType: 'core.identity.legal-entity',
              tenantId,
            },
          }),
          principal: customer,
          transport: {
            correlationId: randomUUID(),
            idempotencyKey: randomUUID(),
            targetModuleKey: 'commerce.customer-context',
          },
        });

        const owner = <Value, Failure>(operation: OwnerOperation<Value, Failure>) =>
          freshOwnerTransaction(runtimeClient, { legalEntityId, tenantId }, operation);

        const createBinding = Effect.fnUntraced(function* createBinding() {
          const partyId = randomUUID();
          const [created] = yield* owner((invoker) =>
            invoker.invoke(ensureRetailProfile, [
              partyId,
              null,
              'AUTHENTICATED',
              EFFECTIVE_AT,
              'AUTHORIZED_ONBOARDING',
              randomUUID(),
              administrator.principalId,
            ]),
          );
          const profileId = ownerPayload(created)?.profileRef?.resourceId ?? (yield* Effect.die('No Retail profile'));
          const { bindingRef } = yield* actions
            .runAction({ ...bindingInvocation(profileId, null, null), registration: bindRetailPortalProfileAction })
            .pipe(Effect.provideContext(context));
          return {
            bindingRef,
            partyRef: {
              moduleId: 'party.registry' as const,
              resourceId: partyId,
              resourceType: 'party.registry.party' as const,
              tenantId,
            },
            profileRef: {
              moduleId: 'commerce.customer-context' as const,
              resourceId: profileId,
              resourceType: 'commerce.customer-context.retail-customer-profile' as const,
              tenantId,
            },
          };
        });
        type Bound = Effect.Success<ReturnType<typeof createBinding>>;
        const alternatives = (bound: Bound) =>
          admin
            .execute<{ readonly source: string; readonly status: string }>(
              sql`select p.source_ref as source, a.status from core.access_assignments a
              join core.access_roles r on r.tenant_id = a.tenant_id and r.role_id = a.role_id
              join core.access_write_provenance p on p.tenant_id = a.tenant_id and p.record_id = a.incarnation_id
              where a.tenant_id = ${tenantId}::uuid and a.principal_id = ${customer.principalId}::uuid
                and r.name = ${PRICING_CUSTOMER_ALTERNATIVES_PORTAL_ROLE.name}
                and p.record_kind = 'assignment' and p.change = 'created'
                and split_part(p.source_ref, ':', 2) = ${bound.bindingRef.resourceId} order by p.source_ref`,
              'objects',
            )
            .pipe(Effect.map((rows) => rows.map(({ source, status }) => ({ source, status }))));

        const mutate = (
          operation: 'grant' | 'revoke',
          bound: Bound,
          permissionCode: RetailPortalPermissionCode,
          expected: { readonly bindingRevision?: number; readonly grantRevision: number | null },
          idempotencyKey: string = randomUUID(),
          reason = `Support ${operation}`,
        ) => {
          const invocation = {
            payload: Schema.decodeUnknownSync(GrantRetailPortalPermissionPayloadSchema)({
              bindingRef: bound.bindingRef,
              expectedBindingRevision: expected.bindingRevision ?? 1,
              expectedGrantRevision: expected.grantRevision,
              permissionCode,
              reason,
            }),
            principal: administrator,
            transport: { correlationId: randomUUID(), idempotencyKey, targetModuleKey: 'commerce.customer-context' },
          };
          const run =
            operation === 'grant'
              ? actions.runAction({ ...invocation, registration: grantRetailPortalPermissionAction })
              : actions.runAction({ ...invocation, registration: revokeRetailPortalPermissionAction });
          return run.pipe(Effect.provideContext(context));
        };

        /** One request of the customer's unchanged session through the gate, the owner overlay and the handler. */
        const accessDecision = (
          bound: Bound,
          requiredPermission: RetailPortalPermissionCode,
          runtime: typeof reads = reads,
        ) =>
          runtime
            .runRead({
              input: Schema.decodeUnknownSync(RetailAccessDecisionRequestSchema)({
                profileRef: bound.profileRef,
                requiredPermission,
              }),
              principal: customer,
              registration: retailAccessDecisionRead,
              transport: { correlationId: randomUUID() },
            })
            .pipe(
              Effect.map(({ decision }) => decision.allowed),
              Effect.catchTag('ReadPermissionDenied', () => Effect.succeed(false)),
            );
        const allows = (bound: Bound, requiredPermission: RetailPortalPermissionCode) =>
          accessDecision(bound, requiredPermission).pipe(Effect.provideContext(context));
        const allowedCodes = (bound: Bound) =>
          Effect.filter(RETAIL_PORTAL_SELF_SERVICE_BASELINE, (code) => allows(bound, code), { concurrency: 1 });
        const bindingRead = (bound: Bound) =>
          reads
            .runRead({
              input: Schema.decodeUnknownSync(RetailPortalProfileBindingReadRequestSchema)({
                bindingRef: bound.bindingRef,
                profileRef: bound.profileRef,
              }),
              principal: customer,
              registration: retailPortalProfileBindingReadRead,
              transport: { correlationId: randomUUID() },
            })
            .pipe(Effect.provideContext(context));
        /** The history Read itself; no Order owner is composed, so an admitted request only finds it unavailable. */
        const historyRead = (bound: Bound) =>
          reads
            .runRead({
              input: Schema.decodeUnknownSync(RetailOrderHistoryRequestSchema)({ profileRef: bound.profileRef }),
              principal: customer,
              registration: retailOrderHistoryRead,
              transport: { correlationId: randomUUID() },
            })
            .pipe(Effect.provideContext(context));
        /** Which profiles one person may act for, as its channel asks before it knows any profile. */
        const subjectsOf = (principal: typeof customer | typeof administrator) =>
          reads
            .runRead({
              input: Schema.decodeUnknownSync(PortalAccessSubjectsRequestSchema)({}),
              principal,
              registration: portalAccessSubjectsRead,
              transport: { correlationId: randomUUID() },
            })
            .pipe(Effect.provideContext(context));
        const listed = (...profiles: readonly Bound[]) => ({
          _tag: 'SUBJECTS_AVAILABLE',
          retailProfiles: EffectArray.sort(
            profiles.map(({ profileRef }) => profileRef.resourceId),
            Order.String,
          ).map((resourceId) => ({
            profileRef: {
              moduleId: 'commerce.customer-context',
              resourceId,
              resourceType: 'commerce.customer-context.retail-customer-profile',
              tenantId,
            },
            state: 'ACTIVE',
          })),
        });
        const legacyAuthorizationState = (bound: Bound) =>
          owner((invoker) =>
            invoker.invoke(legacyReadBinding, [bound.bindingRef.resourceId, customer.principalId]),
          ).pipe(Effect.map(([row]) => ownerPayload(row)?.authorizationState));
        /** What Privacy asks before it lets the customer manage Consent. */
        const consentBinding = (bound: Bound, partyRef: Bound['partyRef'] = bound.partyRef) =>
          reads
            .runRead({
              input: Schema.decodeUnknownSync(RetailConsentBindingRequestSchema)({
                partyRef,
                profileRef: bound.profileRef,
              }),
              principal: customer,
              registration: retailConsentBindingRead,
              transport: { correlationId: randomUUID() },
            })
            .pipe(Effect.provideContext(context));
        /** Where an administrator learns the revisions a grant or revoke must name. */
        const permissionStates = (bound: Bound) =>
          reads
            .runRead({
              input: Schema.decodeUnknownSync(RetailPortalPermissionStatesRequestSchema)({
                bindingRef: bound.bindingRef,
              }),
              principal: administrator,
              registration: retailPortalPermissionStatesRead,
              transport: { correlationId: randomUUID() },
            })
            .pipe(Effect.provideContext(context));
        const ledger = (bound: Bound) =>
          admin.execute<{
            readonly action_invocation_id: string;
            readonly actor_principal_id: string;
            readonly authority: string;
            readonly binding_revision: number;
            readonly catalog_revision: string;
            readonly permission_code: string;
            readonly revision: number;
            readonly transition: string;
          }>(
            sql`select permission_code, binding_revision, revision, transition, authority, catalog_revision,
                  actor_principal_id::text, action_invocation_id::text
                from commerce_customer_context.retail_portal_permission_grant_transitions
                where tenant_id = ${tenantId}::uuid
                  and retail_portal_profile_binding_id = ${bound.bindingRef.resourceId}::uuid
                order by permission_code, binding_revision, revision`,
            'objects',
          );

        // A person without any binding is answered an empty list, never somebody else's profile.
        expect(yield* subjectsOf(customer)).toStrictEqual(listed());
        const first = yield* createBinding();
        const original = `${retailPortalBindingActivationSource(first.bindingRef.resourceId, 1)}:retail.profile.read:1`;
        const regrant = `${retailPortalBindingActivationSource(first.bindingRef.resourceId, 1)}:retail.profile.read:3`;
        expect(yield* alternatives(first)).toStrictEqual([{ source: original, status: 'active' }]);
        const second = yield* createBinding();
        const baseline = sorted(RETAIL_PORTAL_SELF_SERVICE_BASELINE);
        expect(yield* subjectsOf(customer)).toStrictEqual(listed(first, second));
        expect(yield* subjectsOf(administrator)).toStrictEqual(listed());

        // The enrollment bootstrap is the reviewed catalog revision expanded into explicit atomic grants.
        const bootstrap = yield* ledger(first);
        expect(bootstrap.map(({ permission_code }) => permission_code)).toStrictEqual(baseline);
        expect(
          bootstrap.every(
            (row) =>
              row.authority === 'ENROLLMENT_BIND' &&
              row.catalog_revision === RETAIL_PORTAL_PERMISSION_CATALOG_REVISION &&
              row.revision === 1,
          ),
        ).toBe(true);
        expect(sorted(yield* allowedCodes(first))).toStrictEqual(baseline);
        expect(yield* legacyAuthorizationState(first)).toBe('ACTIVE');
        // Every catalog code outside the enrolled set, now or when a later revision adds one, is not held by an existing
        // enrollment: no grant row exists for it and the access decision refuses it (#1794).
        const outsideBaseline = RETAIL_PORTAL_PERMISSION_CODES.filter((code) => !baseline.includes(code));
        expect(outsideBaseline).toContain('retail.notifications.manage');
        for (const code of outsideBaseline) {
          expect(bootstrap.some(({ permission_code }) => permission_code === code)).toBe(false);
          expect(yield* allows(first, code)).toBe(false);
        }

        // Revoke A only: the next request is refused, B and the other profile are untouched.
        const revokeKey = randomUUID();
        const revoked = yield* mutate('revoke', first, HISTORY, { grantRevision: 1 }, revokeKey);
        expect(revoked).toMatchObject({
          catalogRevision: RETAIL_PORTAL_PERMISSION_CATALOG_REVISION,
          grantRevision: 2,
          outcome: 'PERMISSION_REVOKED',
          permissionCode: HISTORY,
        });
        expect(yield* allows(first, HISTORY)).toBe(false);
        expect(yield* allows(first, PROFILE)).toBe(true);
        // #1932: the two Cart codes are atomic grants of catalog revision v2, enrolled with the Binding and independent
        // of each other, of the profile code and of the Repeat Order code. Revoking one leaves every other grant.
        const cartRead = 'retail.cart.read';
        const cartPrepare = 'retail.cart.prepare';
        expect(baseline).toStrictEqual(expect.arrayContaining([cartRead, cartPrepare]));
        expect(yield* allows(first, cartRead)).toBe(true);
        expect(yield* allows(first, cartPrepare)).toBe(true);
        // The purchase-purpose context of #1930 reads these same grants again at every use, from real persistence.
        const purchaseScope = {
          authMethod: 'system' as const,
          correlationId: 'retail-cart-authority',
          legalEntityId,
          principalId: customer.principalId,
          tenantId,
          trustedStorefrontId: PURCHASE_STOREFRONT,
        };
        const claimFor = (operation: 'PREPARE' | 'READ'): PurchasePurposeContextRequest => ({
          candidateDigest: 'a'.repeat(64),
          operation,
          purpose: 'PURCHASE',
          scope: {
            channelId: 'B2C',
            holder: {
              kind: 'PRINCIPAL',
              principalId: customer.principalId,
              purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: first.profileRef.resourceId },
            },
            marketId: PURCHASE_MARKET,
            sellingLegalEntityId: legalEntityId,
            storefrontId: PURCHASE_STOREFRONT,
            tenantId,
          },
        });
        const withAuthority = <Value, Failure>(
          work: (authority: ReturnType<typeof purchasePurposeAuthorityForTransaction>) => Effect.Effect<Value, Failure>,
        ) =>
          owner((invoker) =>
            work(
              purchasePurposeAuthorityForTransaction(
                invoker,
                purchaseScope,
                { legalEntityId, storefrontId: PURCHASE_STOREFRONT },
                { verify: () => Effect.succeed('ELIGIBLE') },
              ),
            ),
          );
        const purchaseKey = ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            ONTOS_PURCHASING_CONTEXT_KEY: Buffer.alloc(32, 6).toString('base64'),
          }),
        );
        const issueContext = (operation: 'PREPARE' | 'READ') =>
          withAuthority((authority) =>
            authority.issue(claimFor(operation)).pipe(Effect.provide(NodeCrypto.layer)),
          ).pipe(
            Effect.provide(purchaseKey),
            Effect.map((issued) => ('contextRef' in issued ? issued.contextRef : labelOf(issued))),
          );
        const verifyContext = (operation: 'PREPARE' | 'READ', contextRef: string) =>
          withAuthority((authority) => authority.verify({ contextRef, request: claimFor(operation) })).pipe(
            Effect.provide(purchaseKey),
            Effect.map(labelOf),
          );
        const prepareContext = yield* issueContext('PREPARE');
        const readContext = yield* issueContext('READ');
        expect(prepareContext.startsWith('ccc:purchase:')).toBe(true);
        expect(readContext.startsWith('ccc:purchase:')).toBe(true);
        expect(yield* verifyContext('PREPARE', prepareContext)).toBe('PURCHASE_CONTEXT_VERIFIED');
        // #1959: the Purchase Currency context of a candidate is this same verification, against the persisted grants.
        const currencyContext = (contextRef: string) =>
          withAuthority((authority) => {
            const request = Schema.decodeUnknownSync(PurchaseCurrencyResolutionRequestSchema)({
              contextRevision: contextRef,
              purchasingContext: {
                candidateDigest: 'a'.repeat(64),
                channelId: 'B2C',
                marketId: PURCHASE_MARKET,
                sellingLegalEntityId: legalEntityId,
                storefrontId: PURCHASE_STOREFRONT,
                tenantId,
              },
              requestedAt: EFFECTIVE_AT,
              subject: {
                authorizationSubject: { kind: 'RETAIL' },
                kind: 'PROFILE',
                profileRef: first.profileRef,
              },
            });
            return purchaseCurrencyPortForCandidates(authority, {
              resolveCurrent: () =>
                Effect.fail(unavailablePurchaseCurrencyDependency('purchasing_context_unavailable', 'cart')),
            })
              .resolveCurrent({
                claimedContext: request.purchasingContext,
                claimedContextRevision: request.contextRevision,
                claimedSubject: request.subject,
                observedAt: EFFECTIVE_AT,
                scope: {
                  legalEntityId,
                  principalId: customer.principalId,
                  storefrontId: PURCHASE_STOREFRONT,
                  tenantId,
                },
              })
              .pipe(
                Effect.map(({ contextRevision }) => contextRevision),
                Effect.catchTag('INCONSISTENT_CURRENCY_POLICY', () => Effect.succeed('REFUSED')),
              );
          }).pipe(Effect.provide(purchaseKey));
        expect(yield* currencyContext(prepareContext)).toBe(prepareContext);
        expect(yield* mutate('revoke', first, cartPrepare, { grantRevision: 1 })).toMatchObject({
          outcome: 'PERMISSION_REVOKED',
          permissionCode: cartPrepare,
        });
        expect(yield* allows(first, cartPrepare)).toBe(false);
        expect(yield* allows(first, cartRead)).toBe(true);
        expect(yield* allows(first, 'retail.repeat_order')).toBe(true);
        // Revocation ends the issued context at its next use: refused against the persisted grants, never "verified".
        expect(yield* verifyContext('PREPARE', prepareContext)).toBe(
          'PURCHASE_CONTEXT_NOT_AUTHORIZED:PERMISSION_NOT_HELD',
        );
        expect(yield* currencyContext(prepareContext)).toBe('REFUSED');
        expect(yield* verifyContext('READ', readContext)).toBe('PURCHASE_CONTEXT_VERIFIED');
        expect(yield* allows(second, cartPrepare)).toBe(true);
        expect(yield* mutate('revoke', first, cartRead, { grantRevision: 1 })).toMatchObject({
          outcome: 'PERMISSION_REVOKED',
          permissionCode: cartRead,
        });
        expect(yield* allows(first, cartRead)).toBe(false);
        expect(yield* allows(first, cartPrepare)).toBe(false);
        expect(yield* verifyContext('READ', readContext)).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED:PERMISSION_NOT_HELD');
        // A grant returns only the code named, never its sibling.
        expect(yield* mutate('grant', first, cartRead, { grantRevision: 2 })).toMatchObject({
          outcome: 'PERMISSION_GRANTED',
          permissionCode: cartRead,
        });
        expect(yield* allows(first, cartRead)).toBe(true);
        expect(yield* allows(first, cartPrepare)).toBe(false);
        expect(yield* mutate('grant', first, cartPrepare, { grantRevision: 2 })).toMatchObject({
          outcome: 'PERMISSION_GRANTED',
          permissionCode: cartPrepare,
        });
        // The re-granted prepare grant verifies the PREPARE context again, from the persisted grant.
        expect(yield* verifyContext('PREPARE', prepareContext)).toBe('PURCHASE_CONTEXT_VERIFIED');
        // The Active binding alone opens no history (#1794).
        expect(yield* Effect.flip(historyRead(first))).toMatchObject({ code: 'read_permission_denied' });
        expect(yield* Effect.flip(historyRead(second))).toMatchObject({ code: 'read_handler_unavailable' });
        expect(sorted(yield* allowedCodes(second))).toStrictEqual(baseline);
        const read = yield* bindingRead(first);
        const withoutHistory = baseline.filter((code) => code !== HISTORY);
        expect(
          Match.value(read).pipe(
            Match.tag('BINDING_AVAILABLE', ({ grantedPermissions }) => grantedPermissions),
            Match.tag('BINDING_RECONCILIATION_REQUIRED', () => null),
            Match.exhaustive,
          ),
        ).toStrictEqual(withoutHistory);
        // A not yet replaced deployment cannot express the narrower set, so it must refuse the binding.
        expect(yield* legacyAuthorizationState(first)).toBeUndefined();
        expect(yield* legacyAuthorizationState(second)).toBe('ACTIVE');

        const administered = yield* permissionStates(first);
        expect(administered).toMatchObject({ bindingRevision: 1, bindingState: 'ACTIVE' });
        expect(administered.permissions.map(({ permissionCode }) => permissionCode)).toStrictEqual([
          ...RETAIL_PORTAL_PERMISSION_CODES,
        ]);
        expect(statesOf(administered, HISTORY, PROFILE, 'retail.notifications.manage')).toStrictEqual([
          [HISTORY, 'REVOKED', 2],
          [PROFILE, 'GRANTED', 1],
          ['retail.notifications.manage', 'NEVER_GRANTED', null],
        ]);
        expect(
          administered.permissions.find(({ permissionCode }) => permissionCode === 'retail.notifications.manage'),
        ).toMatchObject({ enabled: false, meaning: 'Manage notification preferences when enabled.' });

        // Retry, conflicting reuse of the idempotency identity, and a stale expectation.
        expect(yield* Effect.flip(mutate('revoke', first, HISTORY, { grantRevision: 1 }, revokeKey))).toMatchObject({
          code: 'action_already_committed',
        });
        expect(yield* Effect.flip(mutate('revoke', first, PROFILE, { grantRevision: 1 }, revokeKey))).toMatchObject({
          code: 'action_request_hash_conflict',
        });
        expect(yield* Effect.flip(mutate('revoke', first, HISTORY, { grantRevision: 1 }))).toMatchObject({
          code: 'CURRENT_STATE_CONFLICT',
        });
        // A stale bootstrap-like grant that expects a never granted code cannot restore a revoked one.
        expect(yield* Effect.flip(mutate('grant', first, HISTORY, { grantRevision: null }))).toMatchObject({
          code: 'CURRENT_STATE_CONFLICT',
        });
        expect(yield* allows(first, HISTORY)).toBe(false);

        // Two competing grants of the same code: exactly one wins.
        const competing = yield* Effect.all(
          [
            Effect.exit(mutate('grant', first, HISTORY, { grantRevision: 2 })),
            Effect.exit(mutate('grant', first, HISTORY, { grantRevision: 2 })),
          ],
          { concurrency: 2 },
        );
        expect(competing.filter((exit) => Exit.isSuccess(exit))).toHaveLength(1);
        expect(yield* allows(first, HISTORY)).toBe(true);
        expect(yield* legacyAuthorizationState(first)).toBe('ACTIVE');
        yield* mutate('revoke', first, HISTORY, { grantRevision: 3 });

        // A lost commit acknowledgement on each Action (#1794 row 6): PostgreSQL committed, Customer Context never heard.
        // The caller is told the outcome is unconfirmed, the effect exists exactly once, and the repeat of the same
        // request is answered from that commit without a second transition.
        for (const [operation, expectedGrantRevision, nowAllowed] of [
          ['grant', 4, true],
          ['revoke', 5, false],
        ] as const) {
          const key = randomUUID();
          const reason = `Lost acknowledgement of ${operation} ${randomUUID()}`;
          const lostBefore = relay.lost();
          relay.arm(reason);
          expect(
            yield* Effect.flip(
              mutate(operation, first, HISTORY, { grantRevision: expectedGrantRevision }, key, reason),
            ),
          ).toMatchObject({ code: 'action_commit_indeterminate' });
          expect(relay.lost()).toBe(lostBefore + 1);
          expect(yield* allows(first, HISTORY)).toBe(nowAllowed);
          const committed = yield* ledger(first);
          expect(
            committed.filter(
              ({ permission_code, revision }) => permission_code === HISTORY && revision === expectedGrantRevision + 1,
            ),
          ).toHaveLength(1);
          expect(
            yield* Effect.flip(
              mutate(operation, first, HISTORY, { grantRevision: expectedGrantRevision }, key, reason),
            ),
          ).toMatchObject({ code: 'action_already_committed' });
          expect(yield* ledger(first)).toStrictEqual(committed);
          expect(yield* allows(first, HISTORY)).toBe(nowAllowed);
        }

        // As after a restart: a new connection pool and new owner services read the same durable answer.
        const restartedClient = yield* makeTestPgClient(connections.runtime.connectionString);
        const restarted = yield* freshOwnerTransaction(restartedClient, { legalEntityId, tenantId }, (invoker) =>
          profilePersistenceServicesForTransaction(invoker, {
            legalEntityId,
            principalId: customer.principalId,
            tenantId,
          }).retailAccessDecision.decideAccess(
            Schema.decodeUnknownSync(RetailAccessDecisionRequestSchema)({
              profileRef: first.profileRef,
              requiredPermission: HISTORY,
            }),
            customer.principalId,
            tenantId,
          ),
        );
        expect(restarted.decision).toStrictEqual({ allowed: false, outcome: 'PERMISSION_DENIED' });

        expect(yield* alternatives(first)).toStrictEqual([{ source: original, status: 'active' }]);
        yield* mutate('revoke', first, PROFILE, { grantRevision: 1 });
        expect(yield* alternatives(first)).toStrictEqual([{ source: original, status: 'revoked' }]);
        yield* mutate('grant', first, PROFILE, { grantRevision: 2 });
        expect(yield* alternatives(first)).toStrictEqual([
          { source: original, status: 'revoked' },
          { source: regrant, status: 'active' },
        ]);
        const ended = [
          { source: original, status: 'revoked' },
          { source: regrant, status: 'revoked' },
        ];

        // Binding revocation denies everything and rewrites no grant history.
        const beforeBindingRevocation = yield* ledger(first);
        expect(
          yield* actions
            .runAction({
              ...bindingInvocation(first.profileRef.resourceId, 'ACTIVE', 1),
              registration: revokeRetailPortalProfileBindingAction,
            })
            .pipe(Effect.provideContext(context)),
        ).toMatchObject({ outcome: 'BINDING_REVOKED' });
        expect(yield* alternatives(first)).toStrictEqual(ended);
        expect(yield* allowedCodes(first)).toStrictEqual([]);
        expect(yield* subjectsOf(customer)).toStrictEqual(listed(second));
        expect(yield* ledger(first)).toStrictEqual(beforeBindingRevocation);
        expect(
          yield* Effect.flip(mutate('grant', first, PROFILE, { bindingRevision: 2, grantRevision: null })),
        ).toMatchObject({ code: 'BINDING_NOT_ACTIVE' });

        // Recovery restores neither the revoked grant nor, blindly, the baseline.
        expect(
          yield* actions
            .runAction({
              ...bindingInvocation(first.profileRef.resourceId, 'REVOKED', 2),
              registration: recoverRetailPortalProfileBindingAction,
            })
            .pipe(Effect.provideContext(context)),
        ).toMatchObject({ outcome: 'BINDING_RECOVERED' });
        expect(yield* alternatives(first)).toStrictEqual(ended);
        expect(yield* allowedCodes(first)).toStrictEqual([]);
        expect(yield* subjectsOf(customer)).toStrictEqual(listed(second));
        expect(yield* ledger(first)).toStrictEqual(beforeBindingRevocation);
        expect(yield* legacyAuthorizationState(first)).toBeUndefined();
        expect(sorted(yield* allowedCodes(second))).toStrictEqual(baseline);
        expect(
          yield* Effect.flip(mutate('grant', first, PROFILE, { bindingRevision: 1, grantRevision: null })),
        ).toMatchObject({ code: 'CURRENT_STATE_CONFLICT' });

        const recovered = yield* permissionStates(first);
        expect(recovered).toMatchObject({ bindingRevision: 3, bindingState: 'ACTIVE' });
        expect(recovered.permissions.every(({ state }) => state === 'NEVER_GRANTED')).toBe(true);

        // The intended set after recovery is granted explicitly, one code at a time.
        yield* mutate('grant', first, PROFILE, { bindingRevision: 3, grantRevision: null });
        expect(yield* alternatives(first)).toStrictEqual([
          ...ended,
          {
            source: `${retailPortalBindingActivationSource(first.bindingRef.resourceId, 3)}:retail.profile.read:1`,
            status: 'active',
          },
        ]);
        expect(yield* allowedCodes(first)).toStrictEqual([PROFILE]);
        expect(yield* subjectsOf(customer)).toStrictEqual(listed(first, second));

        const audited = (yield* ledger(first)).filter(({ binding_revision }) => binding_revision === 3);
        expect(audited).toMatchObject([
          {
            actor_principal_id: administrator.principalId,
            authority: 'ADMINISTRATION',
            catalog_revision: RETAIL_PORTAL_PERMISSION_CATALOG_REVISION,
            permission_code: PROFILE,
            revision: 1,
            transition: 'GRANTED',
          },
        ]);
        const third = yield* createBinding();
        // Revoking profile reading leaves the still granted Consent management usable, and discloses no profile.
        const fourth = yield* createBinding();
        yield* mutate('revoke', fourth, PROFILE, { grantRevision: 1 });
        expect(yield* Effect.flip(bindingRead(fourth))).toMatchObject({ code: 'read_permission_denied' });
        // Only a profile the person may currently read is offered.
        expect(yield* subjectsOf(customer)).toStrictEqual(listed(first, second, third));
        const established = yield* consentBinding(fourth);
        expect(established).toStrictEqual({
          bindingRef: fourth.bindingRef,
          bindingRevision: 1,
          enrollmentEvidenceRef: 'retail-permission-enrollment',
          freshness: {
            observedAt: established.freshness.observedAt,
            revision: '1',
            sourceModuleId: 'commerce.customer-context',
            status: 'CURRENT',
          },
          // The answer names the profile's own Party, with or without an expected one in the request (#332).
          partyRef: fourth.partyRef,
          principalRef: {
            moduleId: 'core.identity',
            resourceId: customer.principalId,
            resourceType: 'core.identity.principal',
            tenantId,
          },
          profileRef: fourth.profileRef,
          sellingLegalEntityRef: {
            moduleId: 'core.identity',
            resourceId: legalEntityId,
            resourceType: 'core.identity.legal-entity',
            tenantId,
          },
        });
        expect(yield* Effect.flip(consentBinding(fourth, third.partyRef))).toMatchObject({
          code: 'read_handler_not_found',
        });
        yield* mutate('revoke', fourth, 'retail.consent.manage', { grantRevision: 1 });
        expect(yield* Effect.flip(consentBinding(fourth))).toMatchObject({ code: 'read_permission_denied' });

        // An Action's owner decision serializes against a revoke that has not committed yet.
        const actionOverlay = Layer.effect(
          OwnerAuthorizationOverlay,
          Effect.sync(() => {
            const owned = makeCommerceCustomerContextOwnerAuthorizationOverlay();
            // The Read lends a real Core transaction; the owner is asked the question an Action asks.
            return {
              authorize: (transaction, input) => owned.authorize(transaction, { ...input, operation: 'action' }),
            } satisfies (typeof OwnerAuthorizationOverlay)['Service'];
          }),
        );
        const actionContext = yield* Layer.build(
          Layer.mergeAll(fixture.layer.pipe(Layer.provide(actionOverlay)), ownerResolvers),
        );
        const revocationHeld = yield* Deferred.make<null>();
        const commitRevocation = yield* Deferred.make<null>();
        const revocation = yield* Effect.forkScoped(
          owner((invoker) =>
            invoker
              .invoke(mutatePermission, [
                third.bindingRef.resourceId,
                HISTORY,
                1,
                1,
                'REVOKE',
                RETAIL_PORTAL_PERMISSION_CATALOG_REVISION,
                'Concurrent revoke',
                randomUUID(),
                administrator.principalId,
              ])
              .pipe(
                Effect.tap(() => Deferred.succeed(revocationHeld, null)),
                Effect.tap(() => Deferred.await(commitRevocation)),
              ),
          ),
        );
        yield* Deferred.await(revocationHeld);
        const decision = yield* Effect.forkScoped(
          accessDecision(third, HISTORY, Context.get(actionContext, ReadRuntime)).pipe(
            Effect.provideContext(actionContext),
          ),
        );
        yield* Effect.sleep('1 second');
        expect(decision.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(commitRevocation, null);
        expect((yield* Fiber.join(revocation))[0]?.outcome).toBe('PERMISSION_REVOKED');
        expect(yield* Fiber.join(decision)).toBe(false);

        const rewrite = yield* Effect.exit(
          admin.execute(
            sql`update commerce_customer_context.retail_portal_permission_grant_transitions
                set transition = 'GRANTED' where tenant_id = ${tenantId}::uuid`,
          ),
        );
        expect(Exit.isFailure(rewrite)).toBe(true);

        const suspending = yield* createBinding();
        yield* mutate('revoke', suspending, PROFILE, { grantRevision: 1 });
        const revokedOnly = [
          {
            source: `${retailPortalBindingActivationSource(suspending.bindingRef.resourceId, 1)}:retail.profile.read:1`,
            status: 'revoked',
          },
        ];
        expect(yield* alternatives(suspending)).toStrictEqual(revokedOnly);
        const beforeSuspension = yield* ledger(suspending);
        const suspensionHeld = yield* Deferred.make<null>();
        const suspend = owner((invoker, transaction) =>
          Effect.gen(function* suspendBeforeGrant() {
            const [result] = yield* invoker.invoke(transitionProfile, [
              suspending.profileRef.resourceId,
              'RETAIL',
              'ACTIVE',
              1,
              'SUSPENDED',
              EFFECTIVE_AT,
              'Suspend before re-grant',
              true,
              true,
              randomUUID(),
              administrator.principalId,
            ]);
            expect(result?.outcome).toBe('PROFILE_SUSPENDED');
            const [holder] = yield* transaction.execute<{ pid: number }>(
              sql`select pg_backend_pid() as pid`,
              'objects',
            );
            if (!holder) {
              return yield* Effect.die('Missing suspension backend');
            }
            yield* Deferred.succeed(suspensionHeld, null);
            // Commit only once PostgreSQL confirms the permission routine is waiting on this transaction.
            return yield* admin
              .execute<{ pid: number }>(
                sql`select pid from pg_stat_activity
            where datname = current_database() and query like '%mutate_retail_portal_permission%'
              and ${holder.pid}::integer = any(pg_blocking_pids(pid))`,
                'objects',
              )
              .pipe(
                Stream.fromEffectRepeat,
                Stream.take(500),
                Stream.filter((rows) => rows.length > 0),
                Stream.runHead,
                Effect.flatMap(
                  Option.match({
                    onNone: () => Effect.die('PostgreSQL never observed the profile grant waiting for suspension'),
                    onSome: () => Effect.void,
                  }),
                ),
              );
          }),
        );
        const [, denial] = yield* Effect.all(
          [
            suspend,
            Deferred.await(suspensionHeld).pipe(
              Effect.andThen(Effect.flip(mutate('grant', suspending, PROFILE, { grantRevision: 2 }))),
            ),
          ],
          { concurrency: 2 },
        );
        expect(denial).toMatchObject({ code: 'PROFILE_NOT_ACTIVE' });
        expect(yield* ledger(suspending)).toStrictEqual(beforeSuspension);
        expect(yield* alternatives(suspending)).toStrictEqual(revokedOnly);

        // While one of the person's profiles is ambiguous under reconciliation, none is offered in its place (#327).
        const [opened] = yield* owner((invoker) =>
          invoker.invoke(openReconciliation, [
            [second.profileRef.resourceId, third.profileRef.resourceId],
            'portal-subjects-collision',
            'CREATE_COLLISION',
            {
              kind: 'RETAIL',
              partyRef: second.partyRef,
              sellingLegalEntityRef: {
                moduleId: 'core.identity',
                resourceId: legalEntityId,
                resourceType: 'core.identity.legal-entity',
                tenantId,
              },
            },
            {
              decisionRef: 'portal-subjects-decision',
              evidenceKind: 'AUTHORIZED_OPERATOR_DECISION',
              observedAt: EFFECTIVE_AT,
              policyVersion: 'v1',
            },
            EFFECTIVE_AT,
            'PostgreSQL portal subject proof',
            randomUUID(),
            administrator.principalId,
          ]),
        );
        expect(opened?.outcome).toBe('RECONCILIATION_OPENED');
        expect(
          Match.value(yield* subjectsOf(customer)).pipe(
            Match.tag('SUBJECTS_AVAILABLE', ({ retailProfiles }) => retailProfiles),
            Match.tag('SUBJECTS_RECONCILIATION_REQUIRED', () => null),
            Match.exhaustive,
          ),
        ).toBeNull();
        expect(yield* subjectsOf(administrator)).toStrictEqual(listed());
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  300_000,
);
