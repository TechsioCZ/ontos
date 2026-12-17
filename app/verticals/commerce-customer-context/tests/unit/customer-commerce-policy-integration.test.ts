import {
  ActionRuntime,
  defineDatabaseIdentityEnrollment,
  getVerticalRuntimeEntrypoints,
  ReadHandlerUnavailable,
  ScopedRoutineInvocationError,
} from '@app/core-runtime';
import type { ContextAccessService, OperationalScope, ScopedRoutineInvoker } from '@app/core-runtime';
import { decodeActionEndpointHeaders, runGovernedActionHttp } from '@app/core-runtime/http/action-runner';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { Effect, Option, Predicate, Redacted, Result, Schema } from 'effect';
import { Headers } from 'effect/http';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeScriptedBoundAccessGate } from '../../../../packages/core-runtime/src/testing/access-gate.ts';
import type { TestAccessOutcome } from '../../../../packages/core-runtime/src/testing/access-gate.ts';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { openModuleEntrypointGateway } from '../../../../packages/core-runtime/tests/support/open-module-entrypoint-gateway.ts';
import {
  administerPurchaseCurrencyPolicyActionProblem as currencyProblem,
  mapAdministerPurchaseCurrencyPolicyActionProblem,
} from '../../api/administer-purchase-currency-policy-action-problems.ts';
import { commerceCustomerContextApi } from '../../shared/api.ts';
import { CommerceQuantityPolicyCurrentResponseSchema } from '../../shared/apis/commerce-quantity-policy-current.ts';
import { MarketBootstrapPolicyCurrentResponseSchema } from '../../shared/apis/market-bootstrap-policy-current.ts';
import { PaymentTermPolicyCurrentResponseSchema } from '../../shared/apis/payment-term-policy-current.ts';
import { PurchaseCurrencyPolicyCurrentResponseSchema } from '../../shared/apis/purchase-currency-policy-current.ts';
import {
  CommerceQuantityAssignmentPayloadSchema,
  CommerceQuantityRuleAdministrationPayloadSchema,
  CustomerCommercePolicyAdministrationRejected,
  MarketBootstrapPolicyAdministrationPayloadSchema,
  PaymentTermPolicyAdministrationPayloadSchema,
  PurchaseCurrencyPolicyAdministrationPayloadSchema,
  toTrustedPurchaseCurrencyPolicyAdministrationCommand,
  toTrustedCommerceQuantityAssignmentCommand,
} from '../../shared/domain/customer-commerce-policy-administration.ts';
import type { MarketBootstrapPolicyBatchCurrentResponse } from '../../shared/domain/customer-commerce-policy-administration.ts';
import { OutboxPayloadSchema as QuantityAssignmentChangedOutboxPayloadSchema } from '../../shared/outbox/commerce-customer-context-commerce-quantity-rule-assignment-changed.ts';
import { OutboxPayloadSchema as QuantityRuleChangedOutboxPayloadSchema } from '../../shared/outbox/commerce-customer-context-commerce-quantity-rule-changed.ts';
import { OutboxPayloadSchema as MarketBootstrapChangedOutboxPayloadSchema } from '../../shared/outbox/commerce-customer-context-market-bootstrap-policy-changed.ts';
import { OutboxPayloadSchema as PaymentTermChangedOutboxPayloadSchema } from '../../shared/outbox/commerce-customer-context-payment-term-policy-changed.ts';
import { OutboxPayloadSchema as PurchaseCurrencyChangedOutboxPayloadSchema } from '../../shared/outbox/commerce-customer-context-purchase-currency-policy-changed.ts';
import { administerCommerceQuantityRuleAction } from '../../src/actions/administer-commerce-quantity-rule.action.ts';
import { administerMarketBootstrapPolicyAction } from '../../src/actions/administer-market-bootstrap-policy.action.ts';
import { administerPaymentTermPolicyAction } from '../../src/actions/administer-payment-term-policy.action.ts';
import { createAdministerPurchaseCurrencyPolicyCommerceCustomerContextPurchaseCurrencyPolicyChangedOutboxMessage } from '../../src/actions/administer-purchase-currency-policy-commerce-customer-context-purchase-currency-policy-changed.outbox-message.ts';
import { administerPurchaseCurrencyPolicyAction } from '../../src/actions/administer-purchase-currency-policy.action.ts';
import { assignCommerceQuantityRuleAction } from '../../src/actions/assign-commerce-quantity-rule.action.ts';
import { commerceQuantityPolicyCurrentRead } from '../../src/api/commerce-quantity-policy-current.read.ts';
import { marketBootstrapPolicyCurrentRead } from '../../src/api/market-bootstrap-policy-current.read.ts';
import { paymentTermPolicyCurrentRead } from '../../src/api/payment-term-policy-current.read.ts';
import { purchaseCurrencyPolicyCurrentRead } from '../../src/api/purchase-currency-policy-current.read.ts';
import { customerCommercePolicyRepositoryForScope } from '../../src/persistence/customer-commerce-policy-persistence.ts';
import { customerCommercePolicyAdministrationServiceOver } from '../../src/services/customer-commerce-policy-administration.service.ts';
import type { CustomerCommercePolicyAdministrationService } from '../../src/services/customer-commerce-policy-administration.service.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const installAndReadScopeSql =
  "select current_user::text as role, set_config('ontos.tenant_id', $1, true) as tenant_id, set_config('ontos.legal_entity_id', $2, true) as legal_entity_id";
const principalId = '30000000-0000-4000-8000-000000000001';
const purchaseCurrencyRevisionId = '50000000-0000-4000-8000-000000000001';
const stalePurchaseCurrencyRevisionId = '50000000-0000-4000-8000-000000000002';
const paymentTermRevisionId = '50000000-0000-4000-8000-000000000003';
const quantityRuleRevisionId = '50000000-0000-4000-8000-000000000004';
const quantityAssignmentId = '50000000-0000-4000-8000-000000000005';
const marketBootstrapRevisionId = '50000000-0000-4000-8000-000000000006';
const at = '2026-09-21T10:00:00.000Z';
const emptyBootstrapBatch: MarketBootstrapPolicyBatchCurrentResponse = { sellers: [] };

const scopeFields = {
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'session:customer-commerce-policy-integration',
  authMethod: 'session',
  correlationId: 'customer-commerce-policy-integration',
  legalEntityId,
  principalId,
  tenantId,
} as const;
// SAFETY: fixed UUIDs and session metadata satisfy the trusted OperationalScope test contract.
const scope = scopeFields as OperationalScope & { readonly legalEntityId: string };
const actionPrincipal = {
  authBindingId: scopeFields.authBindingId,
  authContextRef: scopeFields.authContextRef,
  authMethod: scopeFields.authMethod,
  legalEntityId,
  principalId,
  tenantId,
} as const;

interface PolicyReadAuthorizationHarnessOptions {
  readonly access: TestAccessOutcome;
  readonly inspectQuantityProfile?: () => Effect.Effect<Schema.Json, SqlError>;
  readonly routineResults?: readonly (readonly [name: string, result: Schema.Json])[];
}

const makePolicyReadAuthorizationHarness = Effect.fn(function* makePolicyReadAuthorizationHarness(
  options: PolicyReadAuthorizationHarnessOptions,
) {
  let handlerQueries = 0;
  const routineCalls: string[] = [];
  const database = {
    executor: yield* makeTestDatabase((text, params) => {
      if (text.includes('transaction_timestamp')) {
        return Effect.succeed([{ operation_at: new Date(at) }]);
      }
      if (text.includes('data_access_events')) {
        return Effect.succeed([]);
      }
      // A session-setting role installs its scope and reads back the connected role in one statement.
      if (text === installAndReadScopeSql) {
        expect(params).toEqual([tenantId, legalEntityId]);
        return Effect.succeed([{ legal_entity_id: legalEntityId, role: 'ontos_runtime', tenant_id: tenantId }]);
      }
      for (const [routineName, result] of options.routineResults ?? []) {
        if (text.includes(routineName)) {
          handlerQueries += 1;
          routineCalls.push(routineName);
          if (
            routineName === 'inspect_commerce_quantity_assignment_profile' &&
            options.inspectQuantityProfile !== undefined
          ) {
            return options.inspectQuantityProfile().pipe(Effect.map((inspection) => [{ result: inspection }]));
          }
          return Effect.succeed([{ result }]);
        }
      }
      return Effect.succeed([]);
    }),
  };
  // Every protected read now asks exactly one Core gate (CUTOVER-PLAN §3.1). The scripted gate
  // records what it was asked, and the retired ContextAccess seam must never be consulted again.
  const gate = makeScriptedBoundAccessGate(options.access);
  const contextAccess: ContextAccessService = {
    contextPermissions: () => Effect.die('v2 reads must not call the context-permission adapter'),
    legalEntities: () => Effect.die('v2 reads must not call the legal-entity adapter'),
    modules: () => Effect.die('v2 reads must not call the module adapter'),
    ownerPermissions: () => Effect.die('v2 reads must not call the owner-permission adapter'),
    resources: () => Effect.die('v2 reads must not call the resource adapter'),
    tenants: () => Effect.die('v2 reads must not call the tenant adapter'),
  };
  const runtime = makeReadRuntime(
    database,
    openModuleEntrypointGateway,
    { resolve: () => Effect.succeed(scope) },
    contextAccess,
    {
      accessDecision: gate.bound,
      databaseIdentities: defineDatabaseIdentityEnrollment([]),
      ownerRegistration: commerceCustomerContextRegistration,
    },
  );
  return {
    askedCapabilityKeys: (): readonly string[] => [
      ...gate.accessDecision.askedDecisions.map((question) => question.carrier.accessDeclaration?.key ?? '<none>'),
      ...gate.accessDecision.askedLists.map((question) => question.carrier.accessDeclaration?.key ?? '<none>'),
    ],
    handlerQueries: () => handlerQueries,
    routineCalls,
    runtime,
  };
});

const emptyStates = () => ({
  load_commerce_quantity_rule_assignments: {
    assignments: [],
    commandReceipts: [],
    generation: 0,
    unassignments: [],
  },
  load_commerce_quantity_rule_state: {
    commandReceipts: [],
    field: 'COMMERCE_QUANTITY_RULE',
    generation: 0,
    lifecycleTransitions: [],
    revisions: [],
  },
  load_market_bootstrap_policy_state: {
    commandReceipts: [],
    field: 'MARKET_BOOTSTRAP',
    generation: 0,
    lifecycleTransitions: [],
    revisions: [],
  },
  load_payment_term_policy_state: {
    commandReceipts: [],
    field: 'PAYMENT_TERM',
    generation: 0,
    lifecycleTransitions: [],
    revisions: [],
  },
  load_purchase_currency_policy_state: {
    commandReceipts: [],
    field: 'PURCHASE_CURRENCY',
    generation: 0,
    lifecycleTransitions: [],
    revisions: [],
  },
});

interface RoutineCall {
  readonly name: string;
  readonly values: readonly unknown[];
}

interface StatefulInvoker {
  readonly calls: RoutineCall[];
  readonly invoker: ScopedRoutineInvoker;
}

const statefulInvoker = (
  bootstrapBatch: MarketBootstrapPolicyBatchCurrentResponse = emptyBootstrapBatch,
  stateOverrides: Readonly<Record<string, Schema.Json>> = {},
  profileInspection: () => Schema.Json = () => ({ outcome: 'VERIFIED' }),
): StatefulInvoker => {
  const calls: RoutineCall[] = [];
  const states = new Map<string, Schema.Json>(Object.entries({ ...emptyStates(), ...stateOverrides }));
  const invoke: ScopedRoutineInvoker['invoke'] = (routine, values) =>
    Effect.sync(() => {
      calls.push({ name: routine.name, values });
      if (routine.name === 'load_current_market_bootstrap_policy_candidates') {
        return [{ result: bootstrapBatch }];
      }
      if (routine.name === 'inspect_commerce_quantity_assignment_profile') {
        return [{ result: profileInspection() }];
      }
      if (routine.name.startsWith('load_')) {
        return [{ result: states.get(routine.name) ?? null }];
      }
      const loadName = routine.name.replace(/^persist_/u, 'load_');
      const payloadValue = [...values].at(1);
      const payload = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.Json }))(payloadValue);
      states.set(loadName, payload.state);
      return [{ result: { applied: true } }];
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))),
      Effect.mapError(
        () =>
          new ScopedRoutineInvocationError({
            code: 'scoped_routine_result_invalid',
            constraint: Option.none(),
            ownerModuleKey: routine.ownerModuleKey,
            postgresCode: Option.none(),
            reason: 'The fixture returned an invalid owner row',
            routineKey: routine.routineKey,
          }),
      ),
    );
  return { calls, invoker: { invoke } };
};

const purchaseCurrencyRevisionInput = {
  effectiveFrom: at,
  effectiveTo: null,
  field: 'PURCHASE_CURRENCY',
  idempotencyKey: 'purchase-currency-create-1',
  lifecycle: 'ACTIVE',
  reason: 'Launch currency',
  revisionId: purchaseCurrencyRevisionId,
  scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
  value: { currencyCode: 'CZK', kind: 'DEFAULT_CURRENCY' },
} as const;
const purchaseCurrencyPayload = Schema.decodeUnknownSync(PurchaseCurrencyPolicyAdministrationPayloadSchema)({
  _tag: 'CREATE_REVISION',
  expectedGeneration: 0,
  revision: purchaseCurrencyRevisionInput,
});

const purchaseCurrencyCommand = toTrustedPurchaseCurrencyPolicyAdministrationCommand(
  purchaseCurrencyPayload,
  {
    actionInvocationId: '60000000-0000-4000-8000-000000000001',
    actorPrincipalId: principalId,
    sellingLegalEntityId: legalEntityId,
    tenantId,
  },
  at,
);
const stalePurchaseCurrencyCommand = toTrustedPurchaseCurrencyPolicyAdministrationCommand(
  Schema.decodeUnknownSync(PurchaseCurrencyPolicyAdministrationPayloadSchema)({
    _tag: 'CREATE_REVISION',
    expectedGeneration: 0,
    revision: {
      ...purchaseCurrencyRevisionInput,
      idempotencyKey: 'purchase-currency-create-2',
      revisionId: stalePurchaseCurrencyRevisionId,
    },
  }),
  {
    actionInvocationId: '60000000-0000-4000-8000-000000000002',
    actorPrincipalId: principalId,
    sellingLegalEntityId: legalEntityId,
    tenantId,
  },
  at,
);

const administrationFields = {
  actionInvocationId: '60000000-0000-4000-8000-000000000003',
  actorPrincipalId: principalId,
  effectiveFrom: at,
  effectiveTo: null,
  idempotencyKey: 'policy-projection-idempotency',
  lifecycle: 'ACTIVE',
  reason: 'Must remain private administration metadata',
  tenantId,
} as const;

const currentProjectionStates = {
  load_commerce_quantity_rule_assignments: {
    assignments: [
      {
        ...administrationFields,
        assignmentId: quantityAssignmentId,
        profile: {
          kind: 'RETAIL',
          profileRef: {
            moduleId: 'commerce.customer-context',
            resourceId: 'retail-profile-1',
            resourceType: 'commerce.customer-context.retail-customer-profile',
            tenantId,
          },
        },
        recordedAt: at,
        ruleRevisionRef: {
          moduleId: 'commerce.customer-context',
          resourceId: quantityRuleRevisionId,
          resourceType: 'commerce.customer-context.commerce-quantity-rule',
          tenantId,
        },
        sellingLegalEntityId: legalEntityId,
      },
    ],
    commandReceipts: [],
    generation: 1,
    unassignments: [],
  },
  load_commerce_quantity_rule_state: {
    commandReceipts: [],
    field: 'COMMERCE_QUANTITY_RULE',
    generation: 1,
    lifecycleTransitions: [],
    revisions: [
      {
        ...administrationFields,
        field: 'COMMERCE_QUANTITY_RULE',
        revisionId: quantityRuleRevisionId,
        scope: { channelId: 'web', kind: 'CHANNEL_SELLER', sellingLegalEntityId: legalEntityId },
        value: {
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
            unitRuleRevision: 2,
          },
          constraintMode: 'REPLACEABLE_ENVELOPE',
          envelope: { kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' },
          kind: 'COMMERCE_QUANTITY_RULE',
          selector: { kind: 'ALL' },
        },
      },
    ],
  },
  load_payment_term_policy_state: {
    commandReceipts: [],
    field: 'PAYMENT_TERM',
    generation: 1,
    lifecycleTransitions: [],
    revisions: [
      {
        ...administrationFields,
        field: 'PAYMENT_TERM',
        revisionId: paymentTermRevisionId,
        scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
        value: {
          kind: 'FALLBACK_PAYMENT_TERM',
          paymentTermRef: {
            moduleId: 'payment.term-catalog',
            resourceId: 'net-14',
            resourceType: 'payment.term-catalog.payment-term',
            tenantId,
          },
        },
      },
    ],
  },
  load_purchase_currency_policy_state: {
    commandReceipts: [],
    field: 'PURCHASE_CURRENCY',
    generation: 1,
    lifecycleTransitions: [],
    revisions: [
      {
        ...administrationFields,
        field: 'PURCHASE_CURRENCY',
        revisionId: purchaseCurrencyRevisionId,
        scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
        value: { currencyCode: 'CZK', kind: 'DEFAULT_CURRENCY' },
      },
    ],
  },
} as const satisfies Readonly<Record<string, Schema.Json>>;

const currentBootstrapBatch = Schema.decodeUnknownSync(MarketBootstrapPolicyCurrentResponseSchema)({
  sellers: [
    {
      candidates: [
        {
          defaultTuple: {
            channelId: 'web',
            commerceMarketId: 'cz-market',
            sellingLegalEntityId: legalEntityId,
          },
          policyRevisionId: marketBootstrapRevisionId,
          scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
        },
      ],
      completeness: {
        observedAt: at,
        ownerRevision: 'MARKET_BOOTSTRAP:1',
        scope: {
          kind: 'EXACT_PREDICATE',
          predicateRef: `commerce.customer-context.policy.market_bootstrap.current.seller.${legalEntityId}`,
        },
      },
      sellingLegalEntityId: legalEntityId,
    },
  ],
});

const currentRoutineResults = [
  ['inspect_commerce_quantity_assignment_profile', { outcome: 'VERIFIED' }],
  ['load_commerce_quantity_rule_assignments', currentProjectionStates.load_commerce_quantity_rule_assignments],
  ['load_commerce_quantity_rule_state', currentProjectionStates.load_commerce_quantity_rule_state],
  ['load_current_market_bootstrap_policy_candidates', currentBootstrapBatch],
  ['load_payment_term_policy_state', currentProjectionStates.load_payment_term_policy_state],
  ['load_purchase_currency_policy_state', currentProjectionStates.load_purchase_currency_policy_state],
] as const satisfies readonly (readonly [name: string, result: Schema.Json])[];

const marketBootstrapPayload = Schema.decodeUnknownSync(MarketBootstrapPolicyAdministrationPayloadSchema)({
  _tag: 'CREATE_REVISION',
  expectedGeneration: 0,
  revision: {
    effectiveFrom: at,
    effectiveTo: null,
    field: 'MARKET_BOOTSTRAP',
    idempotencyKey: 'market-bootstrap-create-1',
    lifecycle: 'ACTIVE',
    reason: 'Launch market defaults',
    revisionId: marketBootstrapRevisionId,
    scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
    value: {
      defaultChannelId: 'web',
      defaultCommerceMarketId: 'cz-market',
      defaultSellingLegalEntityId: legalEntityId,
      kind: 'DEFAULT_MARKET_TUPLE',
    },
  },
});

const paymentTermPayload = Schema.decodeUnknownSync(PaymentTermPolicyAdministrationPayloadSchema)({
  _tag: 'CREATE_REVISION',
  expectedGeneration: 0,
  revision: {
    effectiveFrom: at,
    effectiveTo: null,
    field: 'PAYMENT_TERM',
    idempotencyKey: 'payment-term-create-1',
    lifecycle: 'ACTIVE',
    reason: 'Launch payment term',
    revisionId: paymentTermRevisionId,
    scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
    value: {
      kind: 'FALLBACK_PAYMENT_TERM',
      paymentTermRef: {
        moduleId: 'payment.term-catalog',
        resourceId: 'net-14',
        resourceType: 'payment.term-catalog.payment-term',
        tenantId,
      },
    },
  },
});

const quantityRuleCreateInput = {
  _tag: 'CREATE_REVISION',
  expectedGeneration: 0,
  revision: {
    effectiveFrom: at,
    effectiveTo: null,
    field: 'COMMERCE_QUANTITY_RULE',
    idempotencyKey: 'quantity-rule-create-1',
    lifecycle: 'ACTIVE',
    reason: 'Launch quantity rule',
    revisionId: quantityRuleRevisionId,
    scope: { channelId: 'web', kind: 'CHANNEL_SELLER', sellingLegalEntityId: legalEntityId },
    value: {
      audience: 'SHARED',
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
        unitRuleRevision: 2,
      },
      constraintMode: 'REPLACEABLE_ENVELOPE',
      envelope: { kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' },
      kind: 'COMMERCE_QUANTITY_RULE',
      selector: { kind: 'ALL' },
    },
  },
};

const quantityRulePayload = Schema.decodeUnknownSync(CommerceQuantityRuleAdministrationPayloadSchema)(
  quantityRuleCreateInput,
);

it('requires an explicit audience on new Commerce Quantity Rule writes', () => {
  const { audience, ...legacyValue } = quantityRuleCreateInput.revision.value;
  expect(audience).toBe('SHARED');
  const withoutAudience = {
    ...quantityRuleCreateInput,
    revision: { ...quantityRuleCreateInput.revision, value: legacyValue },
  };
  const decode = Schema.decodeUnknownResult(CommerceQuantityRuleAdministrationPayloadSchema);
  expect(Result.isSuccess(decode(quantityRuleCreateInput))).toBe(true);
  expect(Result.isFailure(decode(withoutAudience))).toBe(true);
});

const quantityAssignmentInput = {
  _tag: 'ASSIGN',
  assignment: {
    assignmentId: quantityAssignmentId,
    effectiveFrom: at,
    effectiveTo: null,
    idempotencyKey: 'quantity-assignment-create-1',
    lifecycle: 'ACTIVE',
    profile: {
      kind: 'RETAIL',
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId: 'retail-profile-1',
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId,
      },
    },
    reason: 'Launch quantity assignment',
    ruleRevisionRef: {
      moduleId: 'commerce.customer-context',
      resourceId: quantityRuleRevisionId,
      resourceType: 'commerce.customer-context.commerce-quantity-rule',
      tenantId,
    },
  },
  expectedGeneration: 0,
};

const quantityAssignmentPayload = Schema.decodeUnknownSync(CommerceQuantityAssignmentPayloadSchema)(
  quantityAssignmentInput,
);

// The governed read runtime decodes every read result closed against its type side
// (core-runtime `reads/runtime.ts`), so a projection carrying private fields is refused there.
const isClosedReadResult =
  <S extends Schema.Constraint>(schema: S) =>
  <Value>(value: Value): boolean =>
    Result.isSuccess(Schema.decodeUnknownResult(Schema.toType(schema), { onExcessProperty: 'error' })(value));

describe('Customer Commerce Policy integration', () => {
  it.effect('persists a changed mutation once, replays idempotently, and maps stale generation', () => {
    const { calls, invoker } = statefulInvoker();
    return Effect.gen(function* mutationRoundTrip() {
      const service = yield* customerCommercePolicyAdministrationServiceOver(invoker, scope);
      const changed = yield* service.administerPurchaseCurrencyPolicy(purchaseCurrencyCommand);
      const replay = yield* service.administerPurchaseCurrencyPolicy(purchaseCurrencyCommand);
      const stale = yield* Effect.flip(service.administerPurchaseCurrencyPolicy(stalePurchaseCurrencyCommand));

      expect(changed.changed).toBe(true);
      expect(changed.generation).toBe(1);
      expect(replay.changed).toBe(false);
      expect(calls.filter(({ name }) => name === 'persist_purchase_currency_policy_state')).toHaveLength(1);
      expect(calls.find(({ name }) => name === 'persist_purchase_currency_policy_state')?.values[0]).toBe(0n);
      expect(stale.code).toBe('GENERATION_CONFLICT');
    });
  });

  it.effect('combines quantity owner sets and rejects an incomplete bootstrap seller exchange', () => {
    const { invoker } = statefulInvoker({ sellers: [] });
    return Effect.gen(function* currentReads() {
      const service = yield* customerCommercePolicyAdministrationServiceOver(invoker, scope);
      const quantity = yield* service.readCurrentCommerceQuantityPolicy(purchaseCurrencyCommand.observedAt);
      const bootstrapFailure = yield* Effect.flip(
        service.readCurrentMarketBootstrapPolicyCandidates({
          at: purchaseCurrencyCommand.observedAt,
          eligibleSellingLegalEntityIds: [legalEntityId],
        }),
      );

      expect(quantity.ruleSet.candidates).toEqual([]);
      expect(quantity.assignmentSet.assignments).toEqual([]);
      expect(quantity.ruleSet.completeness.ownerRevision).toBe('COMMERCE_QUANTITY_RULE:0');
      expect(quantity.assignmentSet.completeness.ownerRevision).toBe('COMMERCE_QUANTITY_ASSIGNMENT:0');
      expect(bootstrapFailure.code).toBe('PERSISTENCE_UNAVAILABLE');
    });
  });

  it.effect('projects resolver-facing Current sets without private administration metadata', () => {
    const { invoker } = statefulInvoker(emptyBootstrapBatch, currentProjectionStates);
    return Effect.gen(function* safeCurrentProjections() {
      const service = yield* customerCommercePolicyAdministrationServiceOver(invoker, scope);
      const currency = yield* service.readCurrentPurchaseCurrencyPolicy(at);
      const paymentTerm = yield* service.readCurrentPaymentTermPolicy(at);
      const quantity = yield* service.readCurrentCommerceQuantityPolicy(at);

      const encodedCurrency = Schema.encodeUnknownSync(PurchaseCurrencyPolicyCurrentResponseSchema)(currency);
      const encodedPaymentTerm = Schema.encodeUnknownSync(PaymentTermPolicyCurrentResponseSchema)(paymentTerm);
      const encodedQuantity = Schema.encodeUnknownSync(CommerceQuantityPolicyCurrentResponseSchema)(quantity);

      expect(Object.keys(currency.candidates[0] ?? {})).toEqual([
        'effectiveFrom',
        'effectiveTo',
        'policyRevisionId',
        'scope',
        'value',
      ]);
      expect(Object.keys(paymentTerm.candidates[0] ?? {})).toEqual([
        'effectiveFrom',
        'effectiveTo',
        'policyRevisionId',
        'scope',
        'value',
      ]);
      expect(Object.keys(quantity.ruleSet.candidates[0] ?? {})).toEqual([
        'effectiveFrom',
        'effectiveTo',
        'policyRevisionId',
        'scope',
        'value',
      ]);
      expect(Object.keys(quantity.assignmentSet.assignments[0] ?? {})).toEqual([
        'assignmentId',
        'effectiveFrom',
        'effectiveTo',
        'profile',
        'ruleRevisionRef',
        'sellingLegalEntityId',
      ]);

      for (const encoded of [encodedCurrency, encodedPaymentTerm, encodedQuantity]) {
        const json = JSON.stringify(encoded);
        expect(json).not.toContain('actionInvocationId');
        expect(json).not.toContain('actorPrincipalId');
        expect(json).not.toContain('idempotencyKey');
        expect(json).not.toContain('lifecycle');
        expect(json).not.toContain('reason');
        expect(json).not.toContain('recordedAt');
      }

      expect(
        isClosedReadResult(PurchaseCurrencyPolicyCurrentResponseSchema)({
          ...currency,
          candidates: [{ ...currency.candidates[0], lifecycle: 'ACTIVE' }],
        }),
      ).toBe(false);
      expect(
        isClosedReadResult(PaymentTermPolicyCurrentResponseSchema)({
          ...paymentTerm,
          candidates: [{ ...paymentTerm.candidates[0], reason: 'private' }],
        }),
      ).toBe(false);
      expect(
        isClosedReadResult(CommerceQuantityPolicyCurrentResponseSchema)({
          ...quantity,
          assignmentSet: {
            ...quantity.assignmentSet,
            assignments: [{ ...quantity.assignmentSet.assignments[0], recordedAt: at }],
          },
        }),
      ).toBe(false);
    });
  });

  it('exposes the registered currency mutation only as the owner POST', () => {
    const { execute } = commerceCustomerContextApi.groups.administerPurchaseCurrencyPolicyAction.endpoints;
    expect(execute.method).toBe('POST');
    expect(execute.path).toBe('/commerce-customer-context/actions/administer-purchase-currency-policy');
  });

  it('distinguishes scope denial from stale writes without exposing owner diagnostics', () => {
    for (const [code, status] of [
      ['SCOPE_MISMATCH', 403],
      ['GENERATION_CONFLICT', 409],
      ['IDEMPOTENCY_CONFLICT', 409],
      ['PERSISTENCE_UNAVAILABLE', 503],
    ] as const) {
      const problem = mapAdministerPurchaseCurrencyPolicyActionProblem(
        new CustomerCommercePolicyAdministrationRejected({
          code,
          reason: 'private owner detail',
          retryable: status === 503,
        }),
      );
      expect(problem.status).toBe(status);
      expect(problem.detail).not.toContain('private owner detail');
    }
  });

  it.effect('refuses unauthenticated, unkeyed, proposal-only and wrong-seller currency writes before mutation', () =>
    Effect.gen(function* currencyIngressDenials() {
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        ownerRegistration: commerceCustomerContextRegistration,
      });
      const attempt = (
        authenticated: boolean,
        endpointHeaders: Record<string, string>,
        payload = purchaseCurrencyPayload,
      ) =>
        decodeActionEndpointHeaders(Headers.fromInput(endpointHeaders)).pipe(
          Effect.orDie,
          Effect.flatMap((decoded) =>
            runGovernedActionHttp({
              endpointHeaders: decoded,
              internalProblem: currencyProblem.internal,
              invalidCorrelationProblem: currencyProblem.invalid,
              mapError: mapAdministerPurchaseCurrencyPolicyActionProblem,
              payload,
              principal: {
                authenticate: () =>
                  authenticated ? Effect.succeed(actionPrincipal) : Effect.fail(currencyProblem.authentication()),
              },
              registration: administerPurchaseCurrencyPolicyAction,
              requestHeaders: {
                authorization: Redacted.make('test-assertion'),
                'x-correlation-id': 'currency-ingress-denials',
              },
            }),
          ),
          Effect.provideService(ActionRuntime, harness.runtime),
          Effect.flip,
        );
      const keyed = { 'idempotency-key': purchaseCurrencyRevisionInput.idempotencyKey };
      expect((yield* attempt(false, keyed)).status).toBe(401);
      expect((yield* attempt(true, {})).status).toBe(428);
      expect((yield* attempt(true, { ...keyed, 'x-action-intent': 'propose' })).status).toBe(403);
      const wrongSeller = Schema.decodeUnknownSync(PurchaseCurrencyPolicyAdministrationPayloadSchema)({
        ...purchaseCurrencyPayload,
        revision: {
          ...purchaseCurrencyRevisionInput,
          scope: { kind: 'SELLER', sellingLegalEntityId: '20000000-0000-4000-8000-000000000002' },
        },
      });
      expect(yield* attempt(true, keyed, wrongSeller)).toMatchObject({
        code: 'purchase_currency_subject_scope_mismatch',
        status: 403,
      });
      expect(harness.snapshot().committed).toHaveLength(0);
    }),
  );

  it.effect('commits every policy family through the real Action runtime', () =>
    Effect.gen(function* actionRuntimeSuccess() {
      const ownerServiceCalls: string[] = [];
      const succeedFrom = (method: string, revisionId: string) => {
        ownerServiceCalls.push(method);
        return Effect.succeed({
          changed: true,
          completeness: {
            observedAt: at,
            ownerRevision: `customer-commerce-policy-runtime:${revisionId}`,
            scope: { kind: 'EXACT_PREDICATE' as const, predicateRef: 'customer-commerce-policy-runtime:current' },
          },
          generation: 1,
          revisionIds: [revisionId],
        });
      };
      const service = {
        administerCommerceQuantityRule: () => succeedFrom('administerCommerceQuantityRule', quantityRuleRevisionId),
        administerMarketBootstrapPolicy: () =>
          succeedFrom('administerMarketBootstrapPolicy', marketBootstrapRevisionId),
        administerPaymentTermPolicy: () => succeedFrom('administerPaymentTermPolicy', paymentTermRevisionId),
        administerPurchaseCurrencyPolicy: () =>
          succeedFrom('administerPurchaseCurrencyPolicy', purchaseCurrencyRevisionId),
        assignCommerceQuantityRule: () => succeedFrom('assignCommerceQuantityRule', quantityAssignmentId),
        readCurrentCommerceQuantityAssignments: () => Effect.die('unused'),
        readCurrentCommerceQuantityPolicy: () => Effect.die('unused'),
        readCurrentCommerceQuantityRules: () => Effect.die('unused'),
        readCurrentMarketBootstrapPolicy: () => Effect.die('unused'),
        readCurrentMarketBootstrapPolicyCandidates: () => Effect.die('unused'),
        readCurrentPaymentTermPolicy: () => Effect.die('unused'),
        readCurrentPurchaseCurrencyPolicy: () => Effect.die('unused'),
      } satisfies CustomerCommercePolicyAdministrationService;
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        ownerRegistration: commerceCustomerContextRegistration,
        services: [
          bindActionTestServices(administerMarketBootstrapPolicyAction, service),
          bindActionTestServices(administerPurchaseCurrencyPolicyAction, service),
          bindActionTestServices(administerPaymentTermPolicyAction, service),
          bindActionTestServices(administerCommerceQuantityRuleAction, service),
          bindActionTestServices(assignCommerceQuantityRuleAction, service),
        ],
      });
      const results = yield* Effect.all(
        [
          harness.runtime.runAction({
            payload: marketBootstrapPayload,
            principal: actionPrincipal,
            registration: administerMarketBootstrapPolicyAction,
            transport: {
              correlationId: 'market-bootstrap-runtime-success',
              idempotencyKey: 'market-bootstrap-create-1',
            },
          }),
          runGovernedActionHttp({
            endpointHeaders: yield* decodeActionEndpointHeaders(
              Headers.fromInput({ 'idempotency-key': purchaseCurrencyRevisionInput.idempotencyKey }),
            ),
            internalProblem: currencyProblem.internal,
            invalidCorrelationProblem: currencyProblem.invalid,
            mapError: mapAdministerPurchaseCurrencyPolicyActionProblem,
            payload: purchaseCurrencyPayload,
            principal: { authenticate: () => Effect.succeed(actionPrincipal) },
            registration: administerPurchaseCurrencyPolicyAction,
            requestHeaders: {
              authorization: Redacted.make('test-assertion'),
              'x-correlation-id': 'purchase-currency-runtime-success',
            },
          }).pipe(Effect.provideService(ActionRuntime, harness.runtime)),
          harness.runtime.runAction({
            payload: paymentTermPayload,
            principal: actionPrincipal,
            registration: administerPaymentTermPolicyAction,
            transport: {
              correlationId: 'payment-term-runtime-success',
              idempotencyKey: 'payment-term-create-1',
            },
          }),
          harness.runtime.runAction({
            payload: quantityRulePayload,
            principal: actionPrincipal,
            registration: administerCommerceQuantityRuleAction,
            transport: {
              correlationId: 'quantity-rule-runtime-success',
              idempotencyKey: 'quantity-rule-create-1',
            },
          }),
          harness.runtime.runAction({
            payload: quantityAssignmentPayload,
            principal: actionPrincipal,
            registration: assignCommerceQuantityRuleAction,
            transport: {
              correlationId: 'quantity-assignment-runtime-success',
              idempotencyKey: 'quantity-assignment-create-1',
            },
          }),
        ],
        { concurrency: 1 },
      );

      expect(results.map(({ generation }) => generation)).toEqual([1, 1, 1, 1, 1]);
      expect(ownerServiceCalls).toEqual([
        'administerMarketBootstrapPolicy',
        'administerPurchaseCurrencyPolicy',
        'administerPaymentTermPolicy',
        'administerCommerceQuantityRule',
        'assignCommerceQuantityRule',
      ]);
      const snapshot = harness.snapshot();
      expect(snapshot.invocations.map(({ actionKey }) => actionKey)).toEqual([
        'commerce.customer-context.administer-market-bootstrap-policy',
        'commerce.customer-context.administer-purchase-currency-policy',
        'commerce.customer-context.administer-payment-term-policy',
        'commerce.customer-context.administer-commerce-quantity-rule',
        'commerce.customer-context.assign-commerce-quantity-rule',
      ]);
      expect(snapshot.committed).toHaveLength(5);
      for (const committed of snapshot.committed) {
        expect(committed.evidence.auditEvidence).not.toEqual({});
        expect(committed.evidence.domainEvents).toHaveLength(1);
        expect(committed.evidence.outboxMessages).toHaveLength(1);
      }
    }),
  );

  it.effect('preserves typed owner rejections for every policy family through the real Action runtime', () =>
    Effect.gen(function* actionLifecycleRejection() {
      const rejection = new CustomerCommercePolicyAdministrationRejected({
        code: 'INVALID_LIFECYCLE_TRANSITION',
        reason: 'The requested lifecycle transition is not valid',
        retryable: false,
      });
      const ownerServiceCalls: string[] = [];
      const rejectFrom = (method: string) => {
        ownerServiceCalls.push(method);
        return Effect.fail(rejection);
      };
      const service = {
        administerCommerceQuantityRule: () => rejectFrom('administerCommerceQuantityRule'),
        administerMarketBootstrapPolicy: () => rejectFrom('administerMarketBootstrapPolicy'),
        administerPaymentTermPolicy: () => rejectFrom('administerPaymentTermPolicy'),
        administerPurchaseCurrencyPolicy: () => rejectFrom('administerPurchaseCurrencyPolicy'),
        assignCommerceQuantityRule: () => rejectFrom('assignCommerceQuantityRule'),
        readCurrentCommerceQuantityAssignments: () => Effect.die('unused'),
        readCurrentCommerceQuantityPolicy: () => Effect.die('unused'),
        readCurrentCommerceQuantityRules: () => Effect.die('unused'),
        readCurrentMarketBootstrapPolicy: () => Effect.die('unused'),
        readCurrentMarketBootstrapPolicyCandidates: () => Effect.die('unused'),
        readCurrentPaymentTermPolicy: () => Effect.die('unused'),
        readCurrentPurchaseCurrencyPolicy: () => Effect.die('unused'),
      } satisfies CustomerCommercePolicyAdministrationService;
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        ownerRegistration: commerceCustomerContextRegistration,
        services: [
          bindActionTestServices(administerMarketBootstrapPolicyAction, service),
          bindActionTestServices(administerPurchaseCurrencyPolicyAction, service),
          bindActionTestServices(administerPaymentTermPolicyAction, service),
          bindActionTestServices(administerCommerceQuantityRuleAction, service),
          bindActionTestServices(assignCommerceQuantityRuleAction, service),
        ],
      });
      const failures = yield* Effect.all(
        [
          harness.runtime
            .runAction({
              payload: marketBootstrapPayload,
              principal: actionPrincipal,
              registration: administerMarketBootstrapPolicyAction,
              transport: {
                correlationId: 'market-bootstrap-lifecycle-rejection',
                idempotencyKey: 'market-bootstrap-create-1',
              },
            })
            .pipe(Effect.flip),
          harness.runtime
            .runAction({
              payload: purchaseCurrencyPayload,
              principal: actionPrincipal,
              registration: administerPurchaseCurrencyPolicyAction,
              transport: {
                correlationId: 'purchase-currency-lifecycle-rejection',
                idempotencyKey: purchaseCurrencyRevisionInput.idempotencyKey,
              },
            })
            .pipe(Effect.flip),
          harness.runtime
            .runAction({
              payload: paymentTermPayload,
              principal: actionPrincipal,
              registration: administerPaymentTermPolicyAction,
              transport: {
                correlationId: 'payment-term-lifecycle-rejection',
                idempotencyKey: 'payment-term-create-1',
              },
            })
            .pipe(Effect.flip),
          harness.runtime
            .runAction({
              payload: quantityRulePayload,
              principal: actionPrincipal,
              registration: administerCommerceQuantityRuleAction,
              transport: {
                correlationId: 'quantity-rule-lifecycle-rejection',
                idempotencyKey: 'quantity-rule-create-1',
              },
            })
            .pipe(Effect.flip),
          harness.runtime
            .runAction({
              payload: quantityAssignmentPayload,
              principal: actionPrincipal,
              registration: assignCommerceQuantityRuleAction,
              transport: {
                correlationId: 'quantity-assignment-lifecycle-rejection',
                idempotencyKey: 'quantity-assignment-create-1',
              },
            })
            .pipe(Effect.flip),
        ],
        { concurrency: 1 },
      );

      for (const failure of failures) {
        expect(Schema.is(CustomerCommercePolicyAdministrationRejected)(failure)).toBe(true);
        expect(failure).toMatchObject({
          code: 'INVALID_LIFECYCLE_TRANSITION',
          reason: rejection.reason,
          retryable: false,
        });
      }
      expect(ownerServiceCalls).toEqual([
        'administerMarketBootstrapPolicy',
        'administerPurchaseCurrencyPolicy',
        'administerPaymentTermPolicy',
        'administerCommerceQuantityRule',
        'assignCommerceQuantityRule',
      ]);
      expect(harness.snapshot().committed).toHaveLength(0);
    }),
  );

  it.effect('short-circuits a missing Action executor before the owner service', () =>
    Effect.gen(function* actionExecutionDenied() {
      let ownerServiceCalls = 0;
      const service = {
        administerCommerceQuantityRule: () => Effect.die('unused'),
        administerMarketBootstrapPolicy: () => Effect.die('unused'),
        administerPaymentTermPolicy: () => Effect.die('unused'),
        administerPurchaseCurrencyPolicy: () => {
          ownerServiceCalls += 1;
          return Effect.die('The denied Action must not reach its owner service');
        },
        assignCommerceQuantityRule: () => Effect.die('unused'),
        readCurrentCommerceQuantityAssignments: () => Effect.die('unused'),
        readCurrentCommerceQuantityPolicy: () => Effect.die('unused'),
        readCurrentCommerceQuantityRules: () => Effect.die('unused'),
        readCurrentMarketBootstrapPolicy: () => Effect.die('unused'),
        readCurrentMarketBootstrapPolicyCandidates: () => Effect.die('unused'),
        readCurrentPaymentTermPolicy: () => Effect.die('unused'),
        readCurrentPurchaseCurrencyPolicy: () => Effect.die('unused'),
      } satisfies CustomerCommercePolicyAdministrationService;
      const harness = yield* makeActionTestHarness({
        access: 'denied',
        ownerRegistration: commerceCustomerContextRegistration,
        services: [bindActionTestServices(administerPurchaseCurrencyPolicyAction, service)],
      });
      const failure = yield* harness.runtime
        .runAction({
          payload: purchaseCurrencyPayload,
          principal: actionPrincipal,
          registration: administerPurchaseCurrencyPolicyAction,
          transport: {
            correlationId: 'policy-action-executor-denied',
            idempotencyKey: purchaseCurrencyRevisionInput.idempotencyKey,
          },
        })
        .pipe(Effect.flip);

      expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
      expect(mapAdministerPurchaseCurrencyPolicyActionProblem(failure).status).toBe(403);
      expect(ownerServiceCalls).toBe(0);
      expect(harness.snapshot().committed).toHaveLength(0);
      expect(harness.snapshot().permissionDenials).toHaveLength(1);
    }),
  );

  it.effect('runs every Current policy read only after its exact capability is allowed by the one gate', () =>
    Effect.gen(function* isolatedCurrentReadAuthority() {
      type AuthorizationHarness = Effect.Success<ReturnType<typeof makePolicyReadAuthorizationHarness>>;
      interface CurrentReadCase {
        readonly capabilityKey: string;
        readonly routineCalls: readonly string[];
        readonly run: (harness: AuthorizationHarness) => Effect.Effect<void, unknown>;
      }
      const currentReads: readonly CurrentReadCase[] = [
        {
          capabilityKey: 'commerce.customer-context.market-bootstrap-policy.read',
          routineCalls: ['load_current_market_bootstrap_policy_candidates'],
          run: (harness) =>
            harness.runtime
              .runRead({
                input: { at, eligibleSellingLegalEntityIds: [legalEntityId] },
                principal: actionPrincipal,
                registration: marketBootstrapPolicyCurrentRead,
                transport: { correlationId: 'market-bootstrap-current-read-authority' },
              })
              .pipe(Effect.asVoid),
        },
        {
          capabilityKey: 'commerce.customer-context.purchase-currency-policy.read',
          routineCalls: ['load_purchase_currency_policy_state'],
          run: (harness) =>
            harness.runtime
              .runRead({
                input: { at },
                principal: actionPrincipal,
                registration: purchaseCurrencyPolicyCurrentRead,
                transport: { correlationId: 'purchase-currency-current-read-authority' },
              })
              .pipe(Effect.asVoid),
        },
        {
          capabilityKey: 'commerce.customer-context.payment-term-policy.read',
          routineCalls: ['load_payment_term_policy_state'],
          run: (harness) =>
            harness.runtime
              .runRead({
                input: { at },
                principal: actionPrincipal,
                registration: paymentTermPolicyCurrentRead,
                transport: { correlationId: 'payment-term-current-read-authority' },
              })
              .pipe(Effect.asVoid),
        },
        {
          capabilityKey: 'commerce.customer-context.commerce-quantity-policy.read',
          routineCalls: [
            'load_commerce_quantity_rule_assignments',
            'load_commerce_quantity_rule_state',
            'inspect_commerce_quantity_assignment_profile',
          ],
          run: (harness) =>
            harness.runtime
              .runRead({
                input: { at },
                principal: actionPrincipal,
                registration: commerceQuantityPolicyCurrentRead,
                transport: { correlationId: 'quantity-current-read-authority' },
              })
              .pipe(Effect.asVoid),
        },
      ];

      for (const currentRead of currentReads) {
        const denied = yield* makePolicyReadAuthorizationHarness({ access: 'denied' });
        const unavailable = yield* makePolicyReadAuthorizationHarness({ access: 'unavailable' });

        // A denied capability refuses before the handler runs; a dead engine is an unavailable
        // authorization answer, which is a 503 rather than a 403 (O48).
        const deniedFailure = yield* Effect.flip(currentRead.run(denied));
        expect(Predicate.isTagged(deniedFailure, 'ReadPermissionDenied')).toBe(true);
        expect(denied.handlerQueries()).toBe(0);
        expect(denied.askedCapabilityKeys()).toEqual([currentRead.capabilityKey]);

        const unavailableFailure = yield* Effect.flip(currentRead.run(unavailable));
        expect(Predicate.isTagged(unavailableFailure, 'ReadPermissionUnavailable')).toBe(true);
        expect(unavailable.handlerQueries()).toBe(0);
        expect(unavailable.askedCapabilityKeys()).toEqual([currentRead.capabilityKey]);

        const allowed = yield* makePolicyReadAuthorizationHarness({
          access: 'allowed',
          routineResults: currentRoutineResults,
        });
        yield* currentRead.run(allowed);

        expect(allowed.askedCapabilityKeys()).toEqual([currentRead.capabilityKey]);
        expect(allowed.handlerQueries()).toBe(currentRead.routineCalls.length);
        expect(new Set(allowed.routineCalls)).toEqual(new Set(currentRead.routineCalls));
      }
    }),
  );

  it.effect(
    'preserves the owner-query outage contract, refuses stale Quantity Current, and recovers unchanged state',
    () =>
      Effect.gen(function* currentQuantityOwnerQueryOutage() {
        let unavailable = false;
        const privateDiagnostic = 'controlled_quantity_owner_private';
        const transportFailure = new SqlError({
          reason: new ConnectionError({
            cause: { code: 'ECONNRESET', message: privateDiagnostic },
            message: privateDiagnostic,
            operation: 'query',
          }),
        });
        const harness = yield* makePolicyReadAuthorizationHarness({
          access: 'allowed',
          inspectQuantityProfile: () =>
            unavailable ? Effect.fail(transportFailure) : Effect.succeed({ outcome: 'VERIFIED' }),
          routineResults: currentRoutineResults,
        });
        const read = () =>
          harness.runtime.runRead({
            input: { at },
            principal: actionPrincipal,
            registration: commerceQuantityPolicyCurrentRead,
            transport: { correlationId: 'quantity-current-owner-query-outage' },
          });
        const positive = yield* read();
        expect(positive.assignmentSet.assignments).toHaveLength(1);
        unavailable = true;
        const failure = yield* Effect.flip(read());
        expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
        expect(failure).toMatchObject({
          cause: {
            cause: {
              code: 'scoped_routine_invocation_failed',
              ownerModuleKey: 'commerce.customer-context',
              postgresCode: Option.some('ECONNRESET'),
              routineKey: 'customer-commerce-policy.inspect-commerce-quantity-assignment-profile',
            },
            code: 'PERSISTENCE_UNAVAILABLE',
            retryable: true,
          },
          code: 'read_handler_unavailable',
          reason: 'Current Commerce Quantity policy is temporarily unavailable',
        });
        expect(JSON.stringify(failure)).not.toContain(privateDiagnostic);
        unavailable = false;
        expect(yield* read()).toEqual(positive);
        expect(
          harness.routineCalls.filter((name) => name === 'inspect_commerce_quantity_assignment_profile'),
        ).toHaveLength(3);
      }),
  );

  it('publishes real Action, outbox, read-scope, audit, and exact permission contracts', () => {
    const actions = [
      administerMarketBootstrapPolicyAction,
      administerPurchaseCurrencyPolicyAction,
      administerPaymentTermPolicyAction,
      administerCommerceQuantityRuleAction,
      assignCommerceQuantityRuleAction,
    ] as const;
    for (const action of actions) {
      expect(action.descriptor.auditEvidenceSchema).toBeDefined();
      expect(action.descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
      expect(action.descriptor.ownerPermissions).toBeUndefined();
      expect(action.descriptor.idempotency).toBe('required');
      expect(action.descriptor.legalEntityScope).toBe('required');
      expect(Object.keys(action.descriptor.domainEvents)).toHaveLength(1);
    }

    expect(new Set(actions.map(({ descriptor }) => descriptor.actionKey)).size).toBe(actions.length);

    expect(marketBootstrapPolicyCurrentRead.descriptor.legalEntityScope).toBe('optional');
    expect(commerceQuantityPolicyCurrentRead.descriptor.legalEntityScope).toBe('required');
    expect(
      [
        marketBootstrapPolicyCurrentRead,
        purchaseCurrencyPolicyCurrentRead,
        paymentTermPolicyCurrentRead,
        commerceQuantityPolicyCurrentRead,
      ].map(({ descriptor }) => descriptor.entrypoint.authorization),
    ).toEqual([{ kind: 'protected' }, { kind: 'protected' }, { kind: 'protected' }, { kind: 'protected' }]);
    expect(
      [
        marketBootstrapPolicyCurrentRead,
        purchaseCurrencyPolicyCurrentRead,
        paymentTermPolicyCurrentRead,
        commerceQuantityPolicyCurrentRead,
      ].map(({ descriptor }) => descriptor.accessDeclaration?.key),
    ).toEqual([
      'commerce.customer-context.market-bootstrap-policy.read',
      'commerce.customer-context.purchase-currency-policy.read',
      'commerce.customer-context.payment-term-policy.read',
      'commerce.customer-context.commerce-quantity-policy.read',
    ]);
    expect(
      (commerceCustomerContextManifest.publicSurface.businessPermissions ?? []).some(({ key }) =>
        key.includes('customer_commerce_policy'),
      ),
    ).toBe(false);
    expect(commerceCustomerContextManifest.publicSurface.api?.['commerce-quantity-resolution']).toBeDefined();
    expect(commerceCustomerContextManifest.publicSurface.api?.['market-bootstrap-resolution']).toBeDefined();
    const runtimeEntrypoints = getVerticalRuntimeEntrypoints(commerceCustomerContextRegistration);
    expect(runtimeEntrypoints.api['commerce-quantity-resolution']).toBeTypeOf('function');
    expect(runtimeEntrypoints.api['market-bootstrap-resolution']).toBeTypeOf('function');

    expect(
      createAdministerPurchaseCurrencyPolicyCommerceCustomerContextPurchaseCurrencyPolicyChangedOutboxMessage(
        Schema.decodeUnknownSync(PurchaseCurrencyChangedOutboxPayloadSchema)({
          changed: true,
          field: 'PURCHASE_CURRENCY',
          generation: 1,
          revisionIds: [purchaseCurrencyRevisionId],
        }),
      ),
    ).toEqual({
      payloadJson: {
        changed: true,
        field: 'PURCHASE_CURRENCY',
        generation: 1,
        revisionIds: [purchaseCurrencyRevisionId],
      },
      producerModuleKey: 'commerce.customer-context',
      topic: 'commerce.customer-context.purchase-currency-policy.changed',
    });

    const outboxContracts = [
      [MarketBootstrapChangedOutboxPayloadSchema, 'MARKET_BOOTSTRAP'],
      [PurchaseCurrencyChangedOutboxPayloadSchema, 'PURCHASE_CURRENCY'],
      [PaymentTermChangedOutboxPayloadSchema, 'PAYMENT_TERM'],
      [QuantityRuleChangedOutboxPayloadSchema, 'COMMERCE_QUANTITY_RULE'],
      [QuantityAssignmentChangedOutboxPayloadSchema, 'COMMERCE_QUANTITY_ASSIGNMENT'],
    ] as const;
    for (const [schema, field] of outboxContracts) {
      expect(
        Schema.is(schema)({ changed: false, field, generation: 1, revisionIds: [purchaseCurrencyRevisionId] }),
      ).toBe(false);
      expect(Schema.is(schema)({ changed: true, field, generation: 1, revisionIds: [] })).toBe(false);
      expect(Schema.is(schema)({ changed: true, field, generation: 1, revisionIds: ['not-a-uuid'] })).toBe(false);
    }
  });
});

describe('quantity assignment profile admission', () => {
  for (const outcome of ['PROFILE_NOT_FOUND', 'PROFILE_KIND_MISMATCH', 'PROFILE_UNVERIFIABLE'] as const) {
    it.effect(`refuses ${outcome} for every effective Current projection without dropping the assignment`, () =>
      Effect.gen(function* currentProfileAdmission() {
        const { calls, invoker } = statefulInvoker(emptyBootstrapBatch, currentProjectionStates, (): Schema.Json => {
          if (outcome === 'PROFILE_UNVERIFIABLE') {
            return { outcome, reason: 'RECONCILIATION_REQUIRED' };
          }
          return { outcome };
        });
        const service = yield* customerCommercePolicyAdministrationServiceOver(invoker, scope);
        for (const read of [
          service.readCurrentCommerceQuantityAssignments(at).pipe(Effect.asVoid),
          service.readCurrentCommerceQuantityPolicy(at).pipe(Effect.asVoid),
          service.readCurrentCommerceQuantityRules(at).pipe(Effect.asVoid),
        ]) {
          const failure = yield* Effect.flip(read);
          expect(failure.code).toBe(
            outcome === 'PROFILE_UNVERIFIABLE' ? 'PERSISTENCE_UNAVAILABLE' : 'BROKEN_ASSIGNMENT',
          );
          expect(failure.retryable).toBe(outcome === 'PROFILE_UNVERIFIABLE');
        }
        expect(calls.filter(({ name }) => name === 'inspect_commerce_quantity_assignment_profile')).toHaveLength(3);
        expect(calls.some(({ name }) => name.startsWith('persist_'))).toBe(false);
      }),
    );
  }

  it.effect('does not re-admit ineffective retained history', () =>
    Effect.gen(function* retainedHistory() {
      const { calls, invoker } = statefulInvoker(emptyBootstrapBatch, currentProjectionStates, () => ({
        outcome: 'PROFILE_NOT_FOUND',
      }));
      const service = yield* customerCommercePolicyAdministrationServiceOver(invoker, scope);
      const current = yield* service.readCurrentCommerceQuantityAssignments('2026-09-20T10:00:00.000Z');
      expect(current.assignments).toEqual([]);
      expect(calls.some(({ name }) => name === 'inspect_commerce_quantity_assignment_profile')).toBe(false);
    }),
  );

  it.effect('admits a new ASSIGN once, preserves replay and CAS, and permits UNASSIGN after profile loss', () =>
    Effect.gen(function* assignmentProfileAdmission() {
      let inspection: Schema.Json = { outcome: 'VERIFIED' };
      const { calls, invoker } = statefulInvoker(
        emptyBootstrapBatch,
        {
          load_commerce_quantity_rule_state: Schema.decodeUnknownSync(Schema.Json)({
            ...currentProjectionStates.load_commerce_quantity_rule_state,
            revisions: currentProjectionStates.load_commerce_quantity_rule_state.revisions.map((revision) => ({
              ...revision,
              value: { ...revision.value, audience: 'ASSIGNMENT_ONLY' },
            })),
          }),
        },
        () => inspection,
      );
      const service = yield* customerCommercePolicyAdministrationServiceOver(invoker, scope);
      const trusted = {
        actionInvocationId: '70000000-0000-4000-8000-000000000001',
        actorPrincipalId: principalId,
        sellingLegalEntityId: legalEntityId,
        tenantId,
      };
      const command = toTrustedCommerceQuantityAssignmentCommand(quantityAssignmentPayload, trusted, at);
      const changed = yield* service.assignCommerceQuantityRule(command);
      expect(changed.changed).toBe(true);
      inspection = { outcome: 'PROFILE_NOT_FOUND' };
      const replay = yield* service.assignCommerceQuantityRule(command);
      expect(replay.changed).toBe(false);
      const stale = yield* Effect.flip(
        service.assignCommerceQuantityRule(
          toTrustedCommerceQuantityAssignmentCommand(
            Schema.decodeUnknownSync(CommerceQuantityAssignmentPayloadSchema)({
              ...quantityAssignmentPayload,
              assignment: { ...quantityAssignmentInput.assignment, idempotencyKey: 'stale-profile-admission' },
            }),
            trusted,
            at,
          ),
        ),
      );
      expect(stale.code).toBe('GENERATION_CONFLICT');
      const unassign = toTrustedCommerceQuantityAssignmentCommand(
        Schema.decodeUnknownSync(CommerceQuantityAssignmentPayloadSchema)({
          _tag: 'UNASSIGN',
          assignmentId: quantityAssignmentId,
          effectiveAt: '2026-09-21T10:00:01.000Z',
          expectedGeneration: 1,
          idempotencyKey: 'unassign-after-profile-loss',
          reason: 'Remove retained broken assignment',
        }),
        trusted,
        at,
      );
      const removed = yield* service.assignCommerceQuantityRule(unassign);
      expect(removed.changed).toBe(true);
      expect(calls.filter(({ name }) => name === 'inspect_commerce_quantity_assignment_profile')).toHaveLength(1);
      expect(calls.filter(({ name }) => name === 'persist_commerce_quantity_rule_assignments')).toHaveLength(2);
      const current = yield* service.readCurrentCommerceQuantityAssignments('2026-09-21T10:00:01.000Z');
      expect(current.assignments).toEqual([]);
    }),
  );

  it.effect('rejects a new missing profile before persistence', () =>
    Effect.gen(function* missingAssignmentProfile() {
      const { calls, invoker } = statefulInvoker(
        emptyBootstrapBatch,
        {
          load_commerce_quantity_rule_state: Schema.decodeUnknownSync(Schema.Json)({
            ...currentProjectionStates.load_commerce_quantity_rule_state,
            revisions: currentProjectionStates.load_commerce_quantity_rule_state.revisions.map((revision) => ({
              ...revision,
              value: { ...revision.value, audience: 'ASSIGNMENT_ONLY' },
            })),
          }),
        },
        () => ({ outcome: 'PROFILE_NOT_FOUND' }),
      );
      const service = yield* customerCommercePolicyAdministrationServiceOver(invoker, scope);
      const command = toTrustedCommerceQuantityAssignmentCommand(
        quantityAssignmentPayload,
        {
          actionInvocationId: '70000000-0000-4000-8000-000000000002',
          actorPrincipalId: principalId,
          sellingLegalEntityId: legalEntityId,
          tenantId,
        },
        at,
      );
      const failure = yield* Effect.flip(service.assignCommerceQuantityRule(command));
      expect(failure).toMatchObject({ code: 'BROKEN_ASSIGNMENT', retryable: false });
      expect(calls.some(({ name }) => name === 'persist_commerce_quantity_rule_assignments')).toBe(false);
    }),
  );
});

describe('quantity profile verification truth', () => {
  for (const reason of [
    'PROFILE_BUSY',
    'RECONCILIATION_REQUIRED',
    'COMPLETED_ALIAS',
    'OWNER_RESPONSE_INVALID',
  ] as const) {
    it.effect(`keeps ${reason} distinct from a missing owner profile`, () =>
      Effect.gen(function* unavailableProfile() {
        const { invoker } = statefulInvoker(emptyBootstrapBatch, currentProjectionStates, () => ({
          outcome: 'PROFILE_UNVERIFIABLE',
          reason,
        }));
        const service = yield* customerCommercePolicyAdministrationServiceOver(invoker, scope);
        const failure = yield* Effect.flip(service.readCurrentCommerceQuantityAssignments(at));
        expect(failure).toMatchObject({
          code: 'PERSISTENCE_UNAVAILABLE',
          reason: {
            COMPLETED_ALIAS:
              'Commerce Quantity assignment profile is a completed alias and cannot be verified as the referenced identity',
            OWNER_RESPONSE_INVALID: 'Commerce Quantity assignment profile owner response cannot be verified',
            PROFILE_BUSY: 'Commerce Quantity assignment profile is busy; retry its owner verification',
            RECONCILIATION_REQUIRED: 'Commerce Quantity assignment profile requires owner reconciliation',
          }[reason],
          retryable: true,
        });
      }),
    );
  }
  for (const result of Schema.decodeUnknownSync(Schema.Array(Schema.Json))([
    null,
    {},
    { outcome: 'UNKNOWN' },
    { outcome: 'PROFILE_UNVERIFIABLE' },
  ])) {
    it.effect(`refuses malformed profile inspection ${JSON.stringify(result)}`, () =>
      Effect.gen(function* malformedOwnerProof() {
        const { invoker } = statefulInvoker(emptyBootstrapBatch, currentProjectionStates, () => result);
        const service = yield* customerCommercePolicyAdministrationServiceOver(invoker, scope);
        const failure = yield* Effect.flip(service.readCurrentCommerceQuantityAssignments(at));
        expect(failure).toMatchObject({ code: 'PERSISTENCE_UNAVAILABLE', retryable: true });
        expect(failure.reason).toBe(
          'Customer Commerce Policy routine returned an invalid result (customer-commerce-policy.inspect-commerce-quantity-assignment-profile)',
        );
      }),
    );
  }
  it.effect('verifies one exact profile identity once for multiple effective relations', () =>
    Effect.gen(function* deduplicatedOwnerProof() {
      const state = currentProjectionStates.load_commerce_quantity_rule_assignments;
      const { calls, invoker } = statefulInvoker(emptyBootstrapBatch, {
        ...currentProjectionStates,
        load_commerce_quantity_rule_assignments: Schema.decodeUnknownSync(Schema.Json)({
          ...state,
          assignments: [
            ...state.assignments,
            ...state.assignments.map((assignment) => ({
              ...assignment,
              assignmentId: '50000000-0000-4000-8000-000000000099',
            })),
          ],
        }),
      });
      const service = yield* customerCommercePolicyAdministrationServiceOver(invoker, scope);
      const current = yield* service.readCurrentCommerceQuantityAssignments(at);
      expect(current.assignments).toHaveLength(2);
      const proofs = calls.filter(({ name }) => name === 'inspect_commerce_quantity_assignment_profile');
      expect(proofs).toEqual([
        { name: 'inspect_commerce_quantity_assignment_profile', values: ['RETAIL', 'retail-profile-1'] },
      ]);
    }),
  );
});

describe('quantity native profile constraint boundary', () => {
  for (const sample of [
    { constraint: 'ccc_quantity_assignment_profile_not_found', expected: 'BROKEN_ASSIGNMENT' },
    { constraint: 'ccc_quantity_assignment_profile_kind_mismatch', expected: 'BROKEN_ASSIGNMENT' },
    { constraint: 'ccc_quantity_assignment_profile_busy', expected: 'PERSISTENCE_UNAVAILABLE' },
    { constraint: 'foreign_profile_not_found', expected: 'PERSISTENCE_UNAVAILABLE' },
    { constraint: null, expected: 'PERSISTENCE_UNAVAILABLE' },
    {
      constraint: 'ccc_quantity_assignment_profile_not_found',
      expected: 'PERSISTENCE_UNAVAILABLE',
      ownerModuleKey: 'foreign.owner',
    },
    {
      constraint: 'ccc_quantity_assignment_profile_not_found',
      expected: 'PERSISTENCE_UNAVAILABLE',
      routineKey: 'foreign.write',
    },
    {
      code: 'scoped_routine_result_invalid',
      constraint: 'ccc_quantity_assignment_profile_not_found',
      expected: 'PERSISTENCE_UNAVAILABLE',
    },
  ]) {
    it.effect(`classifies only an exact owner invocation failure ${JSON.stringify(sample)}`, () =>
      Effect.gen(function* constrainedOwnerFailure() {
        const failure = Schema.decodeUnknownSync(ScopedRoutineInvocationError)({
          _tag: 'ScopedRoutineInvocationError',
          code: 'scoped_routine_invocation_failed',
          ownerModuleKey: 'commerce.customer-context',
          postgresCode: null,
          reason: 'Native guarded write failed',
          routineKey: 'customer-commerce-policy.persist-commerce-quantity-rule-assignments',
          ...sample,
        });
        const invoker: ScopedRoutineInvoker = { invoke: () => Effect.fail(failure) };
        const repository = yield* customerCommercePolicyRepositoryForScope(invoker, scope);
        const result = yield* Effect.flip(
          repository.persistCommerceQuantityRuleAssignments(0, {
            completeness: {
              observedAt: at,
              ownerRevision: 'COMMERCE_QUANTITY_ASSIGNMENT:1',
              scope: {
                kind: 'EXACT_PREDICATE',
                predicateRef: 'commerce.customer-context.policy.commerce_quantity_assignment.current',
              },
            },
            state: { assignments: [], generation: 1 },
          }),
        );
        expect(result.code).toBe(sample.expected);
      }),
    );
  }
});
