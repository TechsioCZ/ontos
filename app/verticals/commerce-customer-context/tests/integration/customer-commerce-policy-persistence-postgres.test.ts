import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { randomUUID } from 'node:crypto';
import {
  ActionRuntime,
  ReadRuntime,
  makeOperationalScopeRepository,
  makeOperationalScopeResolver,
  scopedRoutineInvokerFromTransaction,
  TrustedPrincipalContextSchema,
  OntosModuleDeploymentContractSchema,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeTestOperationalScopeAccess } from '@app/core-runtime/testing/access-gate';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { makeQuantityProfileOwnedDatabase } from '../support/quantity-profile-owned-database.ts';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { Context, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import {
  PurchaseCurrencyPolicyAdministrationPayloadSchema,
  currentCommerceQuantityPolicySet,
  currentPurchaseCurrencyPolicySet,
} from '../../shared/domain/customer-commerce-policy-administration.ts';
import { administerPurchaseCurrencyPolicyAction } from '../../src/actions/administer-purchase-currency-policy.action.ts';
import { administerCommerceQuantityRuleAction } from '../../src/actions/administer-commerce-quantity-rule.action.ts';
import { assignCommerceQuantityRuleAction } from '../../src/actions/assign-commerce-quantity-rule.action.ts';
import { ensureRetailCustomerProfileAction } from '../../src/actions/ensure-retail-customer-profile.action.ts';
import { createCounterpartyPurchasingProfileAction } from '../../src/actions/create-counterparty-purchasing-profile.action.ts';
import { suspendCustomerProfileAction } from '../../src/actions/suspend-customer-profile.action.ts';
import { archiveCustomerProfileAction } from '../../src/actions/archive-customer-profile.action.ts';
import { PartyRegistryRetailPartyResolverFactory } from '../../src/integrations/party-registry-retail-party-resolver.ts';
import { RetailPartyDetailExecutor } from '../../src/integrations/retail-party-detail-executor.ts';
import { PartyDetailResponseSchema } from '@app/party-registry/api/client';
import { ProfileCounterpartyRoleEligibilityResolverFactory } from '../../src/profile-counterparty-role-eligibility.ts';
import { partyRegistryGuestResolverFactoryLive } from '../../src/integrations/party-registry-guest-resolver.ts';
import {
  profileReactivationEligibilityEvaluatorFactoryLive,
  profileReconfirmationPolicyUnavailableLive,
} from '../../src/integrations/profile-reactivation-eligibility.ts';
import { commerceCustomerContextOwnerAuthorizationOverlayLive } from '../../src/persistence/owner-authorization-overlay.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import {
  describePriceGroupTemporalOwner,
  makePriceGroupTemporalComposition,
} from '../support/price-group-temporal-protocol.ts';

import { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import type { EffectPgDatabase } from 'drizzle-orm/effect-postgres';
import { Reactivity } from 'effect/reactivity';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import type { CommerceCustomerContextTransaction } from '../../src/database/types.ts';
import { customerCommercePolicyRepositoryForScope } from '../../src/persistence/customer-commerce-policy-persistence.ts';
import { observedEligibleCounterpartyRole } from '../support/observed-counterparty-role.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const transport = () => ({
  correlationId: randomUUID(),
  idempotencyKey: randomUUID(),
  targetModuleKey: 'commerce.customer-context',
});
const makeQuantityProfileFixture = Effect.fn('QuantityProfileAdmissionTests.fixture')(function* makeFixture() {
  const base = yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, []);
  const ownModule = base.composition.modules.find(({ deployment }) => deployment.appId === ultramodernApiMarker.appId);
  assert.isOk(ownModule !== undefined);
  const ownContract = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(
    ownModule.contractDocument,
  );
  const party = yield* describePriceGroupTemporalOwner('party-registry');
  // Actual owner declarations and compiled identities; the helper's served Federation metadata is
  // SOURCE/TEST-only. The controlled Party facts below do not prove provider transport or deployment.
  const snapshot = yield* makePriceGroupTemporalComposition([
    { contract: ownContract, marker: ownContract.deployment },
    { contract: party.contract, marker: party.marker },
  ]);
  const isolated = yield* makeQuantityProfileOwnedDatabase(snapshot);
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      actionExecutor: 'manager-only',
      actionKeys: [
        ensureRetailCustomerProfileAction.descriptor.actionKey,
        createCounterpartyPurchasingProfileAction.descriptor.actionKey,
        administerPurchaseCurrencyPolicyAction.descriptor.actionKey,
        administerCommerceQuantityRuleAction.descriptor.actionKey,
        assignCommerceQuantityRuleAction.descriptor.actionKey,
        suspendCustomerProfileAction.descriptor.actionKey,
        archiveCustomerProfileAction.descriptor.actionKey,
      ],
      additionalLegalEntity: 'same-tenant',
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: snapshot.composition.revision,
      expectedDeployment: ultramodernApiMarker,
      // Party already belongs to the fixture namespace; this seeds its state without adding grants.
      moduleKeys: ['commerce.customer-context', 'party.registry'],
      ownerRegistration: commerceCustomerContextRegistration,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    }),
    (resource) => resource.close().pipe(Effect.orDie),
  );
  const secondary = fixture.secondaryLegalEntity;
  assert.isOk(secondary !== undefined);
  const principal = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
  const partyIds = new Set<string>([randomUUID(), randomUUID(), randomUUID()]);
  const counterpartyId = randomUUID();
  const roleId = randomUUID();
  // TEST leaf facts only: these exact Tenant/Party/role identities stand in for Party metadata.
  // Unknown input fails closed. CCC identities are produced by the registered Actions below;
  // this fixture makes no claim about Party producer correctness or transport availability.
  const owners = Layer.mergeAll(
    Layer.succeed(RetailPartyDetailExecutor, {
      execute: ({ partyRef }) =>
        Effect.succeed(
          Schema.decodeUnknownSync(PartyDetailResponseSchema)({
            currentFactAssertions: [],
            factHistory: [],
            party: {
              archivedAt:
                partyRef.tenantId === fixture.tenantId && partyIds.has(partyRef.resourceId)
                  ? null
                  : '2020-01-01T00:00:00.000Z',
              createdAt: '2020-01-01T00:00:00.000Z',
              displayName: 'Retail fixture',
              partyRef,
              partyType: 'PERSON',
              revision: 1,
              updatedAt: '2020-01-01T00:00:00.000Z',
            },
            resolution: { aliasChain: [], canonicalPartyRef: partyRef, kind: 'DIRECT', requestedPartyRef: partyRef },
          }),
        ),
    }),
    Layer.succeed(PartyRegistryRetailPartyResolverFactory, {
      make: (scope) => (request) =>
        Effect.succeed(
          scope.tenantId === fixture.tenantId &&
            request.tenantId === fixture.tenantId &&
            partyIds.has(request.partyResourceId)
            ? {
                outcome: 'CURRENT_PARTY_RESOLVED' as const,
                partyResourceId: request.partyResourceId,
                partyResourceRevision: '1',
              }
            : { outcome: 'INVALID_OR_INSUFFICIENT_EVIDENCE' as const },
        ),
    }),
    Layer.succeed(ProfileCounterpartyRoleEligibilityResolverFactory, {
      // Observed like the production resolver: an ELIGIBLE answer is usable for at most 30 seconds.
      make: (scope) => (request) =>
        request.tenantId === fixture.tenantId &&
        scope.tenantId === fixture.tenantId &&
        request.counterpartyResourceId === counterpartyId &&
        [fixture.legalEntityId, secondary.legalEntityId].includes(scope.legalEntityId)
          ? observedEligibleCounterpartyRole({
              managedLegalEntityId: scope.legalEntityId,
              roleResourceId: roleId,
              roleResourceRevision: '2026-01-01T00:00:00.000Z',
            })
          : Effect.succeed({ outcome: 'INDETERMINATE' as const }),
    }),
    partyRegistryGuestResolverFactoryLive,
    profileReactivationEligibilityEvaluatorFactoryLive.pipe(Layer.provide(profileReconfirmationPolicyUnavailableLive)),
    commerceCustomerContextOwnerAuthorizationOverlayLive,
  );
  const context = yield* Layer.build(fixture.layer.pipe(Layer.provideMerge(owners)));
  const runtime = Context.get(context, ActionRuntime);
  const readRuntime = Context.get(context, ReadRuntime);

  const effectiveAt = DateTime.formatIso(yield* DateTime.now);
  const createRetail = (partyId: string) =>
    runtime
      .runAction({
        payload: {
          effectiveAt,
          subject: {
            kind: 'RETAIL',
            partyRef: {
              moduleId: 'party.registry',
              resourceId: partyId,
              resourceType: 'party.registry.party',
              tenantId: fixture.tenantId,
            },
            sellingLegalEntityRef: {
              moduleId: 'core.identity',
              resourceId: fixture.legalEntityId,
              resourceType: 'core.identity.legal-entity',
              tenantId: fixture.tenantId,
            },
          },
          trigger: 'ENSURE_BEFORE_ORDER_ACCEPTANCE',
        },
        principal,
        registration: ensureRetailCustomerProfileAction,
        transport: transport(),
      })
      .pipe(Effect.provideContext(context));
  const createCounterparty = runtime
    .runAction({
      payload: {
        effectiveAt,
        subject: {
          counterpartyRef: {
            moduleId: 'party.registry',
            resourceId: counterpartyId,
            resourceType: 'party.registry.counterparty',
            tenantId: fixture.tenantId,
          },
          kind: 'COUNTERPARTY',
        },
        trigger: 'ENSURE_BEFORE_ORDER_ACCEPTANCE',
      },
      principal,
      registration: createCounterpartyPurchasingProfileAction,
      transport: transport(),
    })
    .pipe(Effect.provideContext(context));
  const [partyId] = partyIds;
  assert.isOk(partyId !== undefined);
  const retail = yield* createRetail(partyId);
  const counterparty = yield* createCounterparty;
  yield* fixture.grantResourceAccess(retail.profileRef, fixture.manager.principalId, 'writer');
  yield* fixture.grantResourceAccess(counterparty.profileRef, fixture.manager.principalId, 'writer');
  return {
    context,
    counterparty,
    createRetail,
    effectiveAt,
    fixture,
    isolated,
    partyIds,
    principal,
    readRuntime,
    retail,
    runtime,
    secondary,
    snapshot,
    transport,
  };
});

type CommerceCustomerContextTestDatabase = EffectPgDatabase<typeof commerceCustomerContextRelations>;
const one = <Row>(rows: readonly Row[]): Row => {
  const [row] = rows;
  if (row === undefined) {
    throw new Error('Expected one database row');
  }
  return row;
};

const commandReceiptsThrough = (generation: number) => {
  const receipts: { readonly fingerprint: string; readonly idempotencyKey: string }[] = [];
  for (let currentGeneration = 1; currentGeneration <= generation; currentGeneration += 1) {
    receipts.push({
      fingerprint: `generation-${currentGeneration}`,
      idempotencyKey: `generation-${currentGeneration}`,
    });
  }
  return receipts;
};

const readPolicyAt = <OriginalValue, SharedValue>(
  database: CommerceCustomerContextTestDatabase,
  ownerScope: Parameters<typeof customerCommercePolicyRepositoryForScope>[1],
  at: string,
  originalValue: OriginalValue,
  sharedValue: SharedValue,
) =>
  database.transaction((transaction) =>
    Effect.gen(function* readOwnerPolicy() {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${ownerScope.tenantId}, true),
        set_config('ontos.legal_entity_id', ${ownerScope.legalEntityId ?? ''}, true)`,
        'objects',
      );
      const invoker = scopedRoutineInvokerFromTransaction(
        (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
        ownerScope,
      );
      const repository = yield* customerCommercePolicyRepositoryForScope(invoker, ownerScope);
      const rules = yield* repository.loadCommerceQuantityRuleState;
      const assignments = yield* repository.loadCommerceQuantityRuleAssignments;
      expect(
        rules.revisions.find(({ revisionId }) => revisionId === 'd3320000-0000-4000-8000-000000000001')?.value,
      ).toEqual(originalValue);
      expect(
        rules.revisions.find(({ revisionId }) => revisionId === 'd3320000-0000-4000-8000-000000000003')?.value,
      ).toEqual(sharedValue);
      return currentCommerceQuantityPolicySet(rules, assignments, at);
    }),
  );

const runOwnedPolicyAcceptance = Effect.fn('QuantityProfileAdmissionTests.ownedPolicyAcceptance')(
  function* ownedPolicyAcceptance(
    owner: Effect.Success<ReturnType<typeof makeQuantityProfileFixture>>,
    admin: CommerceCustomerContextTestDatabase,
    runtime: CommerceCustomerContextTestDatabase,
    coreRuntime: Effect.Success<typeof testCoreDatabase>,
  ) {
    const { tenantId } = owner.fixture;
    const { legalEntityId } = owner.fixture;
    const emptyLegalEntityId = owner.secondary.legalEntityId;
    const actorId = owner.fixture.manager.principalId;
    // TEST-native writer attribution only. These SQL cases do not claim a Core Action invocation.
    const nativeCommandId = randomUUID();
    const otherTenantId = randomUUID();
    const currencyRevisionId = 'd3310000-0000-4000-8000-000000000001';
    const adjacentCurrencyRevisionId = 'd3310000-0000-4000-8000-000000000002';
    const quantityRevisionId = 'd3320000-0000-4000-8000-000000000001';
    const paymentTermRevisionId = 'd3320000-0000-4000-8000-000000000002';
    const bootstrapRevisionId = 'd3330000-0000-4000-8000-000000000001';
    const replacementBootstrapRevisionId = 'd3330000-0000-4000-8000-000000000002';
    const dormantBootstrapRevisionId = 'd3330000-0000-4000-8000-000000000003';
    const firstAssignmentId = 'd3340000-0000-4000-8000-000000000001';
    const replacementAssignmentId = 'd3340000-0000-4000-8000-000000000002';
    const replacementBoundary = '2031-01-01T00:00:00.000Z';

    interface JsonResult extends Record<string, unknown> {
      readonly result: unknown;
    }

    interface PurchaseCurrencyStateResult extends Record<string, unknown> {
      readonly result: {
        readonly commandReceipts: readonly { readonly fingerprint: string; readonly idempotencyKey: string }[];
        readonly generation: number;
        readonly lifecycleTransitions: readonly { readonly revisionId: string }[];
        readonly revisions: readonly {
          readonly effectiveTo: null | string;
          readonly lifecycle: 'ACTIVE' | 'RETIRED' | 'SCHEDULED';
          readonly revisionId: string;
        }[];
      };
    }

    interface PaymentTermStateResult extends Record<string, unknown> {
      readonly result: {
        readonly generation: number;
        readonly revisions: readonly {
          readonly revisionId: string;
          readonly value: {
            readonly kind: string;
            readonly paymentTermRef: { readonly resourceId: string };
          };
        }[];
      };
    }

    interface CommerceQuantityRuleStateResult extends Record<string, unknown> {
      readonly result: {
        readonly generation: number;
        readonly revisions: readonly {
          readonly revisionId: string;
          readonly value: {
            readonly basis: {
              readonly targetDivisibilityRevision: number;
              readonly targetRef: { readonly resourceId: string };
              readonly unitRuleRevision: number;
            };
            readonly envelope: { readonly kind: string };
          };
        }[];
      };
    }

    interface BootstrapCandidatesResult extends Record<string, unknown> {
      readonly result: {
        readonly sellers: readonly {
          readonly candidates: readonly { readonly policyRevisionId: string }[];
          readonly completeness: {
            readonly nextApplicabilityBoundary?: unknown;
            readonly observedAt: unknown;
            readonly ownerRevision: string;
          };
        }[];
      };
    }

    interface RevisionIdentity extends Record<string, unknown> {
      readonly revisionId: string;
    }

    const scoped = <Value, Failure>(
      database: CommerceCustomerContextTestDatabase,
      operation: (transaction: CommerceCustomerContextTransaction) => Effect.Effect<Value, Failure>,
      scopeTenantId?: string,
      scopeLegalEntityId?: string,
    ) =>
      database.transaction((transaction) =>
        Effect.gen(function* scopedOperation() {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id', ${scopeTenantId ?? tenantId}, true),
             set_config('ontos.legal_entity_id', ${scopeLegalEntityId ?? legalEntityId}, true)`,
            'objects',
          );
          return yield* operation(transaction);
        }),
      );

    const currencyRevision = (
      revisionId: string,
      effectiveFrom: string,
      effectiveTo: string | null,
      lifecycle: 'ACTIVE' | 'SCHEDULED' = 'ACTIVE',
    ) => ({
      actionInvocationId: nativeCommandId,
      actorPrincipalId: actorId,
      effectiveFrom,
      effectiveTo,
      field: 'PURCHASE_CURRENCY',
      idempotencyKey: `currency-${revisionId}`,
      lifecycle,
      reason: 'PostgreSQL policy acceptance',
      revisionId,
      scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
      tenantId,
      value: { currencyCode: 'EUR', kind: 'DEFAULT_CURRENCY' },
    });

    type CurrencyRevision = ReturnType<typeof currencyRevision>;

    interface LifecycleTransition {
      readonly actionInvocationId: string;
      readonly actorPrincipalId: string;
      readonly effectiveAt: unknown;
      readonly idempotencyKey: string;
      readonly lifecycle: 'ACTIVE' | 'RETIRED';
      readonly observedAt: unknown;
      readonly reason: string;
      readonly revisionId: string;
    }

    const lifecycleTransition = (
      revisionId: string,
      lifecycle: LifecycleTransition['lifecycle'],
    ): LifecycleTransition => ({
      actionInvocationId: nativeCommandId,
      actorPrincipalId: actorId,
      effectiveAt: replacementBoundary,
      idempotencyKey: `${revisionId}:${lifecycle.toLowerCase()}`,
      lifecycle,
      observedAt: '2029-01-01T00:00:00.000Z',
      reason: 'Scheduled replacement boundary',
      revisionId,
    });

    const currencyPayload = (
      generation: number,
      revisions: readonly CurrencyRevision[],
      lifecycleTransitions: readonly LifecycleTransition[] = [],
    ) => ({
      completeness: {
        observedAt: '2029-01-01T00:00:00.000Z',
        ownerRevision: `PURCHASE_CURRENCY:${generation}`,
        scope: {
          kind: 'EXACT_PREDICATE',
          predicateRef: 'commerce.customer-context.policy.purchase_currency.current',
        },
      },
      state: {
        commandReceipts: commandReceiptsThrough(generation),
        field: 'PURCHASE_CURRENCY',
        generation,
        lifecycleTransitions,
        revisions,
      },
    });

    type CurrencyPayload = ReturnType<typeof currencyPayload>;

    const quantityAssignment = (assignmentId: string, effectiveFrom: string) => ({
      actionInvocationId: nativeCommandId,
      actorPrincipalId: actorId,
      assignmentId,
      effectiveFrom,
      effectiveTo: '2035-01-01T00:00:00.000Z',
      idempotencyKey: `assignment-${assignmentId}`,
      lifecycle: 'ACTIVE',
      profile: {
        kind: 'RETAIL',
        profileRef: {
          moduleId: 'commerce.customer-context',
          resourceId: owner.retail.profileRef.resourceId,
          resourceType: 'commerce.customer-context.retail-customer-profile',
          tenantId,
        },
      },
      reason: 'PostgreSQL assignment acceptance',
      recordedAt: '2029-01-01T00:00:00.000Z',
      ruleRevisionRef: {
        moduleId: 'commerce.customer-context',
        resourceId: quantityRevisionId,
        resourceType: 'commerce.customer-context.commerce-quantity-rule',
        tenantId,
      },
      sellingLegalEntityId: legalEntityId,
    });

    type QuantityAssignment = ReturnType<typeof quantityAssignment>;

    const quantityUnassignment = (idempotencyKey: string) => ({
      actionInvocationId: nativeCommandId,
      actorPrincipalId: actorId,
      assignmentId: firstAssignmentId,
      effectiveAt: '2032-01-01T00:00:00.000Z',
      idempotencyKey,
      observedAt: '2029-01-01T00:00:00.000Z',
      reason: 'Scheduled unassignment',
    });

    type QuantityUnassignment = ReturnType<typeof quantityUnassignment>;

    const assignmentPayload = (
      generation: number,
      assignments: readonly QuantityAssignment[],
      unassignments: readonly QuantityUnassignment[],
    ) => ({
      completeness: {
        observedAt: '2029-01-01T00:00:00.000Z',
        ownerRevision: `COMMERCE_QUANTITY_ASSIGNMENT:${generation}`,
        scope: {
          kind: 'EXACT_PREDICATE',
          predicateRef: 'commerce.customer-context.policy.commerce_quantity_assignment.current',
        },
      },
      state: {
        assignments,
        commandReceipts: commandReceiptsThrough(generation),
        generation,
        unassignments,
      },
    });

    type AssignmentPayload = ReturnType<typeof assignmentPayload>;

    const firstRevision = currencyRevision(currencyRevisionId, '2030-01-01T00:00:00.000Z', null);
    const secondRevision = currencyRevision(adjacentCurrencyRevisionId, replacementBoundary, null, 'SCHEDULED');
    const replacementTransitions = [
      lifecycleTransition(currencyRevisionId, 'RETIRED'),
      lifecycleTransition(adjacentCurrencyRevisionId, 'ACTIVE'),
    ] as const;
    const persistCurrency = (expectedGeneration: number, payload: CurrencyPayload) =>
      scoped(runtime, (transaction) =>
        transaction.execute<JsonResult>(
          sql`select * from commerce_customer_context.persist_purchase_currency_policy_state(
            ${tenantId}::uuid, ${legalEntityId}::uuid, ${expectedGeneration}::bigint,
            ${JSON.stringify(payload)}::jsonb)`,
          'objects',
        ),
      );

    yield* persistCurrency(0, currencyPayload(1, [firstRevision]));
    yield* persistCurrency(1, currencyPayload(2, [firstRevision, secondRevision], replacementTransitions));

    const loaded = yield* scoped(runtime, (transaction) =>
      transaction
        .execute<PurchaseCurrencyStateResult>(
          sql`select * from commerce_customer_context.load_purchase_currency_policy_state(
            ${tenantId}::uuid, ${legalEntityId}::uuid)`,
          'objects',
        )
        .pipe(Effect.map(one)),
    );
    expect(loaded.result).toMatchObject({ generation: 2 });
    expect(loaded.result.revisions).toHaveLength(2);
    expect(loaded.result.commandReceipts).toHaveLength(2);
    expect(loaded.result.lifecycleTransitions).toHaveLength(2);
    expect(loaded.result.revisions.find(({ revisionId }) => revisionId === currencyRevisionId)).toMatchObject({
      effectiveTo: null,
      lifecycle: 'ACTIVE',
    });

    const beforeBoundary = yield* scoped(admin, (transaction) =>
      transaction
        .execute<RevisionIdentity>(
          sql`select policy_revision_id::text as "revisionId"
            from commerce_customer_context.purchase_currency_policy_revisions
           where tenant_id = ${tenantId}::uuid
             and legal_entity_id = ${legalEntityId}::uuid
             and applicable_from <= '2030-12-31T23:59:59.000Z'::timestamptz
             and (applicable_to is null or '2030-12-31T23:59:59.000Z'::timestamptz < applicable_to)`,
          'objects',
        )
        .pipe(Effect.map(one)),
    );
    const atBoundary = yield* scoped(admin, (transaction) =>
      transaction
        .execute<RevisionIdentity>(
          sql`select policy_revision_id::text as "revisionId"
            from commerce_customer_context.purchase_currency_policy_revisions
           where tenant_id = ${tenantId}::uuid
             and legal_entity_id = ${legalEntityId}::uuid
             and applicable_from <= ${replacementBoundary}::timestamptz
             and (applicable_to is null or ${replacementBoundary}::timestamptz < applicable_to)`,
          'objects',
        )
        .pipe(Effect.map(one)),
    );
    expect(beforeBoundary.revisionId).toBe(currencyRevisionId);
    expect(atBoundary.revisionId).toBe(adjacentCurrencyRevisionId);

    yield* scoped(admin, (transaction) =>
      transaction.execute(sql`update commerce_customer_context.purchase_currency_policy_revisions
                             set applicable_to = '2032-01-01T00:00:00.000Z'
                           where policy_revision_id = ${adjacentCurrencyRevisionId}::uuid`),
    );
    yield* scoped(admin, (transaction) =>
      transaction.execute(sql`update commerce_customer_context.purchase_currency_policy_revisions
                             set applicable_to = null
                           where policy_revision_id = ${adjacentCurrencyRevisionId}::uuid`),
    );

    yield* Effect.flip(persistCurrency(1, currencyPayload(2, [firstRevision, secondRevision], replacementTransitions)));
    yield* Effect.flip(persistCurrency(2, currencyPayload(3, [secondRevision], replacementTransitions)));

    yield* Effect.flip(
      scoped(admin, (transaction) =>
        transaction.execute(sql`update commerce_customer_context.purchase_currency_policy_revisions
                               set currency_code = 'USD'
                             where policy_revision_id = ${currencyRevisionId}::uuid`),
      ),
    );
    yield* Effect.flip(
      scoped(admin, (transaction) =>
        transaction.execute(sql`delete from commerce_customer_context.purchase_currency_policy_revisions
                             where policy_revision_id = ${currencyRevisionId}::uuid`),
      ),
    );
    yield* Effect.flip(
      scoped(admin, (transaction) =>
        transaction.execute(sql`insert into commerce_customer_context.purchase_currency_policy_revisions
      (policy_revision_id, tenant_id, legal_entity_id, scope_kind, channel_id, storefront_id,
       effective_from, applicable_from, lifecycle, idempotency_key, action_invocation_id, actor_principal_id,
       reason, rule_kind, currency_code)
      values (gen_random_uuid(), ${tenantId}::uuid, ${legalEntityId}::uuid,
        'STOREFRONT_CHANNEL_SELLER', 'web', 'store', '2032-01-01T00:00:00.000Z',
        '2032-01-01T00:00:00.000Z', 'ACTIVE',
        'invalid-storefront-scope', ${nativeCommandId}::uuid, ${actorId}::uuid, 'Invalid scope',
        'DEFAULT_CURRENCY', 'EUR')`),
      ),
    );
    yield* Effect.flip(
      scoped(admin, (transaction) =>
        transaction.execute(sql`insert into commerce_customer_context.purchase_currency_policy_revisions
      (policy_revision_id, tenant_id, legal_entity_id, scope_kind, effective_from, effective_to,
       applicable_from, applicable_to, lifecycle, idempotency_key, action_invocation_id,
       actor_principal_id, reason, rule_kind, currency_code)
      values (gen_random_uuid(), ${tenantId}::uuid, ${legalEntityId}::uuid, 'SELLER',
        '2030-06-01T00:00:00.000Z', '2030-07-01T00:00:00.000Z', '2030-06-01T00:00:00.000Z',
        '2030-07-01T00:00:00.000Z', 'ACTIVE', 'overlap',
        ${nativeCommandId}::uuid, ${actorId}::uuid, 'Overlap', 'DEFAULT_CURRENCY', 'USD')`),
      ),
    );
    for (const [idempotencyKey, currencyCode] of [
      ['allowed-currency-eur', 'EUR'],
      ['allowed-currency-usd', 'USD'],
    ] as const) {
      yield* scoped(admin, (transaction) =>
        transaction.execute(sql`insert into commerce_customer_context.purchase_currency_policy_revisions
      (policy_revision_id, tenant_id, legal_entity_id, scope_kind, effective_from, effective_to,
       applicable_from, applicable_to, lifecycle, idempotency_key, action_invocation_id,
       actor_principal_id, reason, rule_kind, currency_code)
      values (gen_random_uuid(), ${tenantId}::uuid, ${legalEntityId}::uuid, 'SELLER',
        '2030-06-01T00:00:00.000Z', '2030-07-01T00:00:00.000Z', '2030-06-01T00:00:00.000Z',
        '2030-07-01T00:00:00.000Z', 'ACTIVE', ${idempotencyKey},
        ${nativeCommandId}::uuid, ${actorId}::uuid, 'Allowed currency',
    'ALLOWED_CURRENCY_CONSTRAINT', ${currencyCode})`),
      );
    }

    const paymentTermPayload = {
      completeness: {
        observedAt: '2029-01-01T00:00:00.000Z',
        ownerRevision: 'PAYMENT_TERM:1',
        scope: {
          kind: 'EXACT_PREDICATE',
          predicateRef: 'commerce.customer-context.policy.payment_term.current',
        },
      },
      state: {
        commandReceipts: commandReceiptsThrough(1),
        field: 'PAYMENT_TERM',
        generation: 1,
        lifecycleTransitions: [],
        revisions: [
          {
            actionInvocationId: nativeCommandId,
            actorPrincipalId: actorId,
            effectiveFrom: '2041-01-01T00:00:00.000Z',
            effectiveTo: '2042-01-01T00:00:00.000Z',
            field: 'PAYMENT_TERM',
            idempotencyKey: 'payment-term-persisted',
            lifecycle: 'ACTIVE',
            reason: 'PostgreSQL Payment Term policy acceptance',
            revisionId: paymentTermRevisionId,
            scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
            tenantId,
            value: {
              kind: 'FALLBACK_PAYMENT_TERM',
              paymentTermRef: {
                moduleId: 'payment.term-catalog',
                resourceId: 'term-persisted',
                resourceType: 'payment.term-catalog.payment-term',
                tenantId,
              },
            },
          },
        ],
      },
    };
    yield* scoped(runtime, (transaction) =>
      transaction.execute<JsonResult>(
        sql`select * from commerce_customer_context.persist_payment_term_policy_state(
      ${tenantId}::uuid, ${legalEntityId}::uuid, 0::bigint, ${JSON.stringify(paymentTermPayload)}::jsonb)`,
        'objects',
      ),
    );
    const loadedPaymentTerm = yield* scoped(runtime, (transaction) =>
      transaction
        .execute<PaymentTermStateResult>(
          sql`select * from commerce_customer_context.load_payment_term_policy_state(
        ${tenantId}::uuid, ${legalEntityId}::uuid)`,
          'objects',
        )
        .pipe(Effect.map(one)),
    );
    expect(loadedPaymentTerm.result).toMatchObject({ generation: 1 });
    expect(loadedPaymentTerm.result.revisions).toHaveLength(1);
    expect(loadedPaymentTerm.result.revisions[0]).toMatchObject({
      revisionId: paymentTermRevisionId,
      value: {
        kind: 'FALLBACK_PAYMENT_TERM',
        paymentTermRef: { resourceId: 'term-persisted' },
      },
    });
    yield* Effect.flip(
      scoped(runtime, (transaction) =>
        transaction.execute<JsonResult>(
          sql`select * from commerce_customer_context.persist_payment_term_policy_state(
        ${tenantId}::uuid, ${legalEntityId}::uuid, 0::bigint, ${JSON.stringify(paymentTermPayload)}::jsonb)`,
          'objects',
        ),
      ),
    );

    yield* scoped(admin, (transaction) =>
      transaction.execute(sql`insert into commerce_customer_context.payment_term_policy_revisions
    (policy_revision_id, tenant_id, legal_entity_id, scope_kind, effective_from, effective_to,
     applicable_from, applicable_to, lifecycle, idempotency_key, action_invocation_id,
     actor_principal_id, reason, rule_kind, payment_term_resource_id)
    values (gen_random_uuid(), ${tenantId}::uuid, ${legalEntityId}::uuid, 'SELLER',
      '2030-01-01T00:00:00.000Z', '2031-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z',
      '2031-01-01T00:00:00.000Z', 'ACTIVE', 'fallback-payment-term-a',
      ${nativeCommandId}::uuid, ${actorId}::uuid, 'Fallback payment term', 'FALLBACK_PAYMENT_TERM', 'term-a')`),
    );
    yield* Effect.flip(
      scoped(admin, (transaction) =>
        transaction.execute(sql`insert into commerce_customer_context.payment_term_policy_revisions
      (policy_revision_id, tenant_id, legal_entity_id, scope_kind, effective_from, effective_to,
       applicable_from, applicable_to, lifecycle, idempotency_key, action_invocation_id,
       actor_principal_id, reason, rule_kind, payment_term_resource_id)
      values (gen_random_uuid(), ${tenantId}::uuid, ${legalEntityId}::uuid, 'SELLER',
        '2030-06-01T00:00:00.000Z', '2030-07-01T00:00:00.000Z', '2030-06-01T00:00:00.000Z',
        '2030-07-01T00:00:00.000Z', 'ACTIVE', 'fallback-payment-term-b',
        ${nativeCommandId}::uuid, ${actorId}::uuid, 'Conflicting fallback', 'FALLBACK_PAYMENT_TERM', 'term-b')`),
      ),
    );
    for (const [idempotencyKey, paymentTermResourceId] of [
      ['applicable-payment-term-a', 'term-a'],
      ['applicable-payment-term-b', 'term-b'],
    ] as const) {
      yield* scoped(admin, (transaction) =>
        transaction.execute(sql`insert into commerce_customer_context.payment_term_policy_revisions
      (policy_revision_id, tenant_id, legal_entity_id, scope_kind, effective_from, effective_to,
       applicable_from, applicable_to, lifecycle, idempotency_key, action_invocation_id,
       actor_principal_id, reason, rule_kind, payment_term_resource_id)
      values (gen_random_uuid(), ${tenantId}::uuid, ${legalEntityId}::uuid, 'SELLER',
        '2030-06-01T00:00:00.000Z', '2030-07-01T00:00:00.000Z', '2030-06-01T00:00:00.000Z',
        '2030-07-01T00:00:00.000Z', 'ACTIVE', ${idempotencyKey},
        ${nativeCommandId}::uuid, ${actorId}::uuid, 'Applicable payment term',
        'APPLICABLE_PAYMENT_TERM_CONSTRAINT', ${paymentTermResourceId})`),
      );
    }
    yield* Effect.flip(
      scoped(
        runtime,
        (transaction) =>
          transaction.execute(sql`select * from commerce_customer_context.load_purchase_currency_policy_state(
        ${otherTenantId}::uuid, ${legalEntityId}::uuid)`),
        tenantId,
      ),
    );

    const bootstrapPayload = {
      completeness: {
        observedAt: '2029-01-01T00:00:00.000Z',
        ownerRevision: 'MARKET_BOOTSTRAP:1',
        scope: {
          kind: 'EXACT_PREDICATE',
          predicateRef: 'commerce.customer-context.policy.market_bootstrap.current',
        },
      },
      state: {
        field: 'MARKET_BOOTSTRAP',
        generation: 1,
        lifecycleTransitions: [
          lifecycleTransition(bootstrapRevisionId, 'RETIRED'),
          lifecycleTransition(replacementBootstrapRevisionId, 'ACTIVE'),
        ],
        revisions: [
          {
            actionInvocationId: nativeCommandId,
            actorPrincipalId: actorId,
            effectiveFrom: '2030-01-01T00:00:00.000Z',
            effectiveTo: null,
            field: 'MARKET_BOOTSTRAP',
            idempotencyKey: 'bootstrap-1',
            lifecycle: 'ACTIVE',
            reason: 'Bootstrap fixture',
            revisionId: bootstrapRevisionId,
            scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
            tenantId,
            value: {
              defaultChannelId: 'web',
              defaultCommerceMarketId: 'cz',
              defaultSellingLegalEntityId: legalEntityId,
              kind: 'DEFAULT_MARKET_TUPLE',
            },
          },
          {
            actionInvocationId: nativeCommandId,
            actorPrincipalId: actorId,
            effectiveFrom: replacementBoundary,
            effectiveTo: null,
            field: 'MARKET_BOOTSTRAP',
            idempotencyKey: 'bootstrap-2',
            lifecycle: 'SCHEDULED',
            reason: 'Replacement bootstrap fixture',
            revisionId: replacementBootstrapRevisionId,
            scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
            tenantId,
            value: {
              defaultChannelId: 'mobile',
              defaultCommerceMarketId: 'sk',
              defaultSellingLegalEntityId: legalEntityId,
              kind: 'DEFAULT_MARKET_TUPLE',
            },
          },
          {
            actionInvocationId: nativeCommandId,
            actorPrincipalId: actorId,
            effectiveFrom: '2031-03-01T00:00:00.000Z',
            effectiveTo: '2031-09-01T00:00:00.000Z',
            field: 'MARKET_BOOTSTRAP',
            idempotencyKey: 'bootstrap-dormant',
            lifecycle: 'SCHEDULED',
            reason: 'Dormant bounded bootstrap fixture',
            revisionId: dormantBootstrapRevisionId,
            scope: { channelId: 'dormant', kind: 'CHANNEL_SELLER', sellingLegalEntityId: legalEntityId },
            tenantId,
            value: {
              defaultChannelId: 'dormant',
              defaultCommerceMarketId: 'cz',
              defaultSellingLegalEntityId: legalEntityId,
              kind: 'DEFAULT_MARKET_TUPLE',
            },
          },
        ],
      },
    };
    yield* scoped(runtime, (transaction) =>
      transaction.execute(sql`select * from commerce_customer_context.persist_market_bootstrap_policy_state(
    ${tenantId}::uuid, ${legalEntityId}::uuid, 0::bigint, ${JSON.stringify(bootstrapPayload)}::jsonb)`),
    );
    const bootstrapCandidates = yield* scoped(runtime, (transaction) =>
      transaction
        .execute<BootstrapCandidatesResult>(
          sql`select * from commerce_customer_context.load_current_market_bootstrap_policy_candidates(
        ${tenantId}::uuid,
        array[${legalEntityId}::uuid, ${legalEntityId}::uuid, ${emptyLegalEntityId}::uuid],
        '2030-06-01T00:00:00.000Z'::timestamptz)`,
          'objects',
        )
        .pipe(Effect.map(one)),
    );
    const sellerPartitions = bootstrapCandidates.result.sellers;
    expect(sellerPartitions).toHaveLength(2);
    expect(sellerPartitions[0]?.candidates).toHaveLength(1);
    expect(sellerPartitions[0]?.candidates[0]?.policyRevisionId).toBe(bootstrapRevisionId);
    expect(sellerPartitions[0]?.completeness.observedAt).toBe('2030-06-01T00:00:00+00:00');
    expect(sellerPartitions[0]?.completeness.nextApplicabilityBoundary).toBe('2031-01-01T00:00:00+00:00');
    expect(sellerPartitions[1]?.candidates).toHaveLength(0);
    expect(sellerPartitions[1]?.completeness.ownerRevision).toBe(
      `MARKET_BOOTSTRAP:${tenantId}:${emptyLegalEntityId}:0`,
    );
    const bootstrapCandidatesAtBoundary = yield* scoped(runtime, (transaction) =>
      transaction
        .execute<BootstrapCandidatesResult>(
          sql`select * from commerce_customer_context.load_current_market_bootstrap_policy_candidates(
        ${tenantId}::uuid, array[${legalEntityId}::uuid], ${replacementBoundary}::timestamptz)`,
          'objects',
        )
        .pipe(Effect.map(one)),
    );
    expect(bootstrapCandidatesAtBoundary.result.sellers[0]?.candidates[0]?.policyRevisionId).toBe(
      replacementBootstrapRevisionId,
    );
    expect(bootstrapCandidatesAtBoundary.result.sellers[0]?.completeness.observedAt).toBe('2031-01-01T00:00:00+00:00');
    expect(bootstrapCandidatesAtBoundary.result.sellers[0]?.completeness.nextApplicabilityBoundary).toBe(
      '2031-09-01T00:00:00+00:00',
    );

    const quantityRulePayload = {
      completeness: {
        observedAt: '2029-01-01T00:00:00.000Z',
        ownerRevision: 'COMMERCE_QUANTITY_RULE:1',
        scope: {
          kind: 'EXACT_PREDICATE',
          predicateRef: 'commerce.customer-context.policy.commerce_quantity_rule.current',
        },
      },
      state: {
        commandReceipts: commandReceiptsThrough(1),
        field: 'COMMERCE_QUANTITY_RULE',
        generation: 1,
        lifecycleTransitions: [],
        revisions: [
          {
            actionInvocationId: nativeCommandId,
            actorPrincipalId: actorId,
            effectiveFrom: '2030-01-01T00:00:00.000Z',
            effectiveTo: '2040-01-01T00:00:00.000Z',
            field: 'COMMERCE_QUANTITY_RULE',
            idempotencyKey: 'quantity-valid',
            lifecycle: 'ACTIVE',
            reason: 'PostgreSQL Commerce Quantity Rule acceptance',
            revisionId: quantityRevisionId,
            scope: { channelId: 'web', kind: 'CHANNEL_SELLER', sellingLegalEntityId: legalEntityId },
            tenantId,
            value: {
              audience: 'ASSIGNMENT_ONLY',
              basis: {
                targetDivisibilityRevision: 1,
                targetRef: {
                  moduleId: 'commerce.catalog',
                  resourceId: '55555555-5555-4555-8555-555555555555',
                  resourceType: 'commerce.catalog.variant',
                  tenantId,
                },
                unitRef: {
                  moduleId: 'commerce.catalog',
                  resourceId: '66666666-6666-4666-8666-666666666666',
                  resourceType: 'commerce.catalog.product-unit',
                  tenantId,
                },
                unitRuleRevision: 1,
              },
              constraintMode: 'REPLACEABLE_ENVELOPE',
              envelope: { kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' },
              kind: 'COMMERCE_QUANTITY_RULE',
              selector: { kind: 'ALL' },
            },
          },
        ],
      },
    };
    yield* scoped(runtime, (transaction) =>
      transaction.execute<JsonResult>(
        sql`select * from commerce_customer_context.persist_commerce_quantity_rule_state(
      ${tenantId}::uuid, ${legalEntityId}::uuid, 0::bigint, ${JSON.stringify(quantityRulePayload)}::jsonb)`,
        'objects',
      ),
    );
    const loadedQuantityRule = yield* scoped(runtime, (transaction) =>
      transaction
        .execute<CommerceQuantityRuleStateResult>(
          sql`select * from commerce_customer_context.load_commerce_quantity_rule_state(
        ${tenantId}::uuid, ${legalEntityId}::uuid)`,
          'objects',
        )
        .pipe(Effect.map(one)),
    );
    expect(loadedQuantityRule.result).toMatchObject({ generation: 1 });
    expect(loadedQuantityRule.result.revisions).toHaveLength(1);
    expect(loadedQuantityRule.result.revisions[0]).toMatchObject({
      revisionId: quantityRevisionId,
      value: {
        basis: {
          targetDivisibilityRevision: 1,
          targetRef: { resourceId: '55555555-5555-4555-8555-555555555555' },
          unitRuleRevision: 1,
        },
        envelope: { kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' },
      },
    });
    yield* Effect.flip(
      scoped(runtime, (transaction) =>
        transaction.execute<JsonResult>(
          sql`select * from commerce_customer_context.persist_commerce_quantity_rule_state(
        ${tenantId}::uuid, ${legalEntityId}::uuid, 0::bigint, ${JSON.stringify(quantityRulePayload)}::jsonb)`,
          'objects',
        ),
      ),
    );

    const firstAssignment = quantityAssignment(firstAssignmentId, '2030-01-01T00:00:00.000Z');
    const replacementAssignment = quantityAssignment(replacementAssignmentId, '2032-01-01T00:00:00.000Z');
    const unassignment = quantityUnassignment('unassign-first');
    const persistAssignments = (expectedGeneration: number, payload: AssignmentPayload) =>
      scoped(runtime, (transaction) =>
        transaction.execute<JsonResult>(
          sql`select * from commerce_customer_context.persist_commerce_quantity_rule_assignments(
        ${tenantId}::uuid, ${legalEntityId}::uuid, ${expectedGeneration}::bigint,
        ${JSON.stringify(payload)}::jsonb)`,
          'objects',
        ),
      );
    yield* persistAssignments(0, assignmentPayload(1, [firstAssignment], []));
    yield* persistAssignments(1, assignmentPayload(2, [firstAssignment], [unassignment]));
    yield* persistAssignments(2, assignmentPayload(3, [firstAssignment, replacementAssignment], [unassignment]));

    const originalQuantityRevision = one(quantityRulePayload.state.revisions);
    const sharedRevisionId = 'd3320000-0000-4000-8000-000000000003';
    const sharedRevision = {
      ...originalQuantityRevision,
      idempotencyKey: 'quantity-shared-purchase-unit',
      revisionId: sharedRevisionId,
      value: {
        ...originalQuantityRevision.value,
        audience: 'SHARED',
        basis: { kind: 'PURCHASE_UNIT', unitRef: originalQuantityRevision.value.basis.unitRef },
      },
    };
    const secondQuantityPayload = {
      ...quantityRulePayload,
      completeness: { ...quantityRulePayload.completeness, ownerRevision: 'COMMERCE_QUANTITY_RULE:2' },
      state: {
        ...quantityRulePayload.state,
        commandReceipts: commandReceiptsThrough(2),
        generation: 2,
        revisions: [...quantityRulePayload.state.revisions, sharedRevision],
      },
    };
    yield* scoped(runtime, (transaction) =>
      transaction.execute(
        sql`select * from
  commerce_customer_context.persist_commerce_quantity_rule_state(
    ${tenantId}::uuid, ${legalEntityId}::uuid, 1::bigint, ${JSON.stringify(secondQuantityPayload)}::jsonb)`,
        'objects',
      ),
    );
    const ownerScope = yield* owner.fixture
      .prepareOwner((_transaction, actualScope) => Effect.succeed(actualScope), 'required')
      .pipe(Effect.provideContext(owner.context));
    const currentPolicyAt = (at: string) =>
      readPolicyAt(runtime, ownerScope, at, originalQuantityRevision.value, sharedRevision.value);
    const beforeAssignmentExpiry = yield* currentPolicyAt('2034-12-31T23:59:59.999Z');
    expect(beforeAssignmentExpiry.assignmentSet.assignments).toHaveLength(1);
    const afterAssignmentExpiry = yield* currentPolicyAt('2035-01-01T00:00:00.000Z');
    expect(afterAssignmentExpiry.assignmentSet.assignments).toHaveLength(0);
    expect(afterAssignmentExpiry.ruleSet.candidates).toHaveLength(2);
    expect(
      afterAssignmentExpiry.ruleSet.candidates.find(({ policyRevisionId }) => policyRevisionId === quantityRevisionId)
        ?.value.audience,
    ).toBe('ASSIGNMENT_ONLY');
    expect(
      afterAssignmentExpiry.ruleSet.candidates.find(({ policyRevisionId }) => policyRevisionId === sharedRevisionId)
        ?.value.audience,
    ).toBe('SHARED');
    const illegalSharedAssignment = {
      ...quantityAssignment('d3340000-0000-4000-8000-000000000003', '2032-01-01T00:00:00.000Z'),
      ruleRevisionRef: { ...firstAssignment.ruleRevisionRef, resourceId: sharedRevisionId },
    };
    yield* Effect.flip(
      persistAssignments(
        3,
        assignmentPayload(4, [firstAssignment, replacementAssignment, illegalSharedAssignment], [unassignment]),
      ),
    );

    yield* Effect.flip(
      persistAssignments(
        3,
        assignmentPayload(
          4,
          [firstAssignment, replacementAssignment],
          [unassignment, quantityUnassignment('repeat-unassign-first')],
        ),
      ),
    );
    yield* Effect.flip(
      scoped(admin, (transaction) =>
        transaction.execute(sql`update commerce_customer_context.commerce_quantity_rule_assignments
                               set effective_to = '2034-01-01T00:00:00.000Z'
                             where quantity_rule_assignment_id = ${firstAssignmentId}::uuid`),
      ),
    );
    yield* Effect.flip(
      scoped(admin, (transaction) =>
        transaction.execute(sql`insert into commerce_customer_context.commerce_quantity_rule_revisions
      (tenant_id, legal_entity_id, scope_kind, effective_from, applicable_from, lifecycle, idempotency_key,
       action_invocation_id, actor_principal_id, reason, selector_kind, rule_kind,
       quantity_target_module_id, quantity_target_resource_type, quantity_target_resource_id,
       quantity_target_tenant_id, quantity_target_divisibility_revision, quantity_unit_module_id,
       quantity_unit_resource_type, quantity_unit_resource_id, quantity_unit_tenant_id,
       quantity_unit_rule_revision, restriction_kind)
      values (${tenantId}::uuid, ${legalEntityId}::uuid, 'SELLER', '2030-01-01T00:00:00.000Z',
        '2030-01-01T00:00:00.000Z', 'ACTIVE', 'quantity-invalid-seller',
        ${nativeCommandId}::uuid, ${actorId}::uuid, 'Invalid seller',
        'ALL', 'REPLACEABLE_ENVELOPE', 'commerce.catalog', 'commerce.catalog.variant',
        '55555555-5555-4555-8555-555555555555'::uuid, ${tenantId}::uuid, 1, 'commerce.catalog',
        'commerce.catalog.product-unit', '66666666-6666-4666-8666-666666666666'::uuid,
        ${tenantId}::uuid, 1,
        'NO_COMMERCIAL_QUANTITY_RESTRICTION')`),
      ),
    );
    yield* Effect.flip(
      scoped(admin, (transaction) =>
        transaction.execute(sql`insert into commerce_customer_context.commerce_quantity_rule_assignments
      (tenant_id, legal_entity_id, policy_revision_id, profile_kind, profile_resource_id,
       effective_from, effective_to, applicable_from, applicable_to, lifecycle,
       idempotency_key, action_invocation_id,
       actor_principal_id, reason)
      values (${tenantId}::uuid, ${legalEntityId}::uuid, ${quantityRevisionId}::uuid,
        'RETAIL', ${owner.retail.profileRef.resourceId}, '2029-01-01T00:00:00.000Z', '2031-01-01T00:00:00.000Z',
        '2029-01-01T00:00:00.000Z', '2031-01-01T00:00:00.000Z', 'ACTIVE',
        'assignment-outside-revision', ${nativeCommandId}::uuid, ${actorId}::uuid, 'Outside revision')`),
      ),
    );
    yield* Effect.flip(
      scoped(admin, (transaction) =>
        transaction.execute(sql`insert into commerce_customer_context.commerce_quantity_rule_assignments
      (tenant_id, legal_entity_id, policy_revision_id, profile_kind, profile_resource_id,
       effective_from, effective_to, applicable_from, applicable_to, lifecycle,
       idempotency_key, action_invocation_id,
       actor_principal_id, reason)
      values (${tenantId}::uuid, ${legalEntityId}::uuid, gen_random_uuid(), 'RETAIL', ${owner.retail.profileRef.resourceId},
        '2031-01-01T00:00:00.000Z', '2032-01-01T00:00:00.000Z',
        '2031-01-01T00:00:00.000Z', '2032-01-01T00:00:00.000Z', 'ACTIVE', 'assignment-missing-rule',
        ${nativeCommandId}::uuid, ${actorId}::uuid, 'Missing rule')`),
      ),
    );

    // Execute the real domain service and owner-local SQL on an otherwise empty seller partition.
    // The one gate answers the scope questions now (CUTOVER-PLAN §3.1): the retired ContextAccess
    // port is gone, so the suite scripts the allowed scope decision directly.
    const replacementScope = yield* makeOperationalScopeResolver(
      makeOperationalScopeRepository({ executor: coreRuntime }, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
      makeTestOperationalScopeAccess(),
    ).pipe(
      Effect.flatMap((resolver) =>
        resolver.resolve({
          correlationId: 'owned-policy-secondary-scope',
          legalEntityScope: 'required',
          principal: Schema.decodeUnknownSync(TrustedPrincipalContextSchema)(owner.secondary.manager),
        }),
      ),
      Effect.provideContext(owner.context),
    );
    yield* scoped(
      runtime,
      (transaction) =>
        Effect.gen(function* verifyUninitializedPolicyReads() {
          const executor = scopedRoutineInvokerFromTransaction(
            (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
            replacementScope,
          );
          const repository = yield* customerCommercePolicyRepositoryForScope(executor, replacementScope);
          const reads = [
            repository.loadMarketBootstrapPolicyState,
            repository.loadPurchaseCurrencyPolicyState,
            repository.loadPaymentTermPolicyState,
            repository.loadCommerceQuantityRuleState,
          ];
          const states = yield* Effect.all(reads, { concurrency: 1 });
          expect(states.map(({ generation, revisions }) => ({ count: revisions.length, generation }))).toEqual(
            Array.from({ length: 4 }, () => ({ count: 0, generation: 0 })),
          );
          const assignments = yield* repository.loadCommerceQuantityRuleAssignments;
          expect(assignments.generation).toBe(0);
          expect(assignments.assignments).toHaveLength(0);
        }),
      tenantId,
      emptyLegalEntityId,
    );
    const revisionIds = [
      'd3390000-0000-4000-8000-000000000001',
      'd3390000-0000-4000-8000-000000000002',
      'd3390000-0000-4000-8000-000000000003',
    ];
    for (const [index, revisionId] of revisionIds.entries()) {
      const revision = {
        ...currencyRevision(revisionId, `${2030 + index}-01-01T00:00:00.000Z`, null),
        scope: { kind: 'SELLER', sellingLegalEntityId: emptyLegalEntityId },
        value: { currencyCode: 'CZK', kind: 'DEFAULT_CURRENCY' },
      };
      const payload = yield* Schema.decodeUnknownEffect(PurchaseCurrencyPolicyAdministrationPayloadSchema)(
        index === 0
          ? {
              _tag: 'CREATE_REVISION',
              expectedGeneration: index,
              revision,
            }
          : {
              _tag: 'REPLACE_REVISION',
              expectedGeneration: index,
              replacedRevisionId: revisionIds[index - 1],
              replacement: revision,
            },
      );
      yield* scoped(
        runtime,
        (_transaction) =>
          Effect.gen(function* replacePersistedPolicy() {
            const result = yield* owner.runtime
              .runAction({
                payload,
                principal: owner.secondary.manager,
                registration: administerPurchaseCurrencyPolicyAction,
                transport: owner.transport(),
              })
              .pipe(Effect.provideContext(owner.context));
            expect(result.generation).toBe(index + 1);
          }),
        tenantId,
        emptyLegalEntityId,
      );
    }
    yield* scoped(
      runtime,
      (transaction) =>
        Effect.gen(function* verifyPersistedReplacements() {
          const invoker = scopedRoutineInvokerFromTransaction(
            (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
            replacementScope,
          );
          const repository = yield* customerCommercePolicyRepositoryForScope(invoker, replacementScope);
          const retained = yield* repository.loadPurchaseCurrencyPolicyState;
          expect(retained.revisions).toHaveLength(3);
          expect(retained.revisions.every(({ effectiveTo }) => effectiveTo === null)).toBe(true);
          expect(retained.lifecycleTransitions).toHaveLength(2);
          for (const [index, revisionId] of revisionIds.entries()) {
            const current = currentPurchaseCurrencyPolicySet(retained, `${2030 + index}-01-01T00:00:00.000Z`);
            expect(current.candidates.map(({ policyRevisionId }) => policyRevisionId)).toEqual([revisionId]);
          }
        }),
      tenantId,
      emptyLegalEntityId,
    );
  },
);
it.layer(Layer.merge(nativeServices, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'enforces immutable temporal policy history, typed scopes, assignment integrity, and CAS persistence in owned storage',
    () =>
      Effect.gen(function* ownedPolicyStorage() {
        const owner = yield* makeQuantityProfileFixture();
        // Foreign raw SQL scope is a negative RLS probe, never a trusted Core Principal.
        const adminClient = yield* PgClient.make({
          url: Redacted.make(owner.isolated.connections.admin.connectionString),
        }).pipe(Effect.provideContext(yield* Layer.build(Reactivity.layer)));
        const runtimeClient = yield* PgClient.make({
          url: Redacted.make(owner.isolated.connections.runtime.connectionString),
        }).pipe(Effect.provideContext(yield* Layer.build(Reactivity.layer)));
        const admin = yield* makeWithDefaults({ relations: commerceCustomerContextRelations }).pipe(
          Effect.provideService(PgClient.PgClient, adminClient),
        );
        const runtime = yield* makeWithDefaults({ relations: commerceCustomerContextRelations }).pipe(
          Effect.provideService(PgClient.PgClient, runtimeClient),
        );
        const coreRuntime = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, runtimeClient));
        // Remaining direct SQL assertions verify owner persistence/RLS, not Core authorization.
        // Immutable rows remain until owned database disposal; there is no destructive cleanup.

        yield* runOwnedPolicyAcceptance(owner, admin, runtime, coreRuntime);
      }),
  );
});
