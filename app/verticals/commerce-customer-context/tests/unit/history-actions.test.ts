import { expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import {
  getActionOwnerFactsResolver,
  getActionHandler,
  getActionOwnerPermissionTargetResolver,
  getActionResourcePermissionTargetResolver,
} from '../../../../packages/core-runtime/src/actions/definition.ts';
import { repeatCounterpartyOrderAction } from '../../src/actions/repeat-counterparty-order.action.ts';
import type { RepeatCounterpartyOrderPayload } from '../../src/actions/repeat-counterparty-order.action.ts';
import { repeatRetailOrderAction } from '../../src/actions/repeat-retail-order.action.ts';
import type { RepeatRetailOrderPayload } from '../../src/actions/repeat-retail-order.action.ts';
import {
  HistoryActionUnavailable,
  RepeatOrderConflict,
  RepeatOrderNoRepeatableLines,
} from '../../shared/domain/history-action-errors.ts';
import type { HistoryActionOwnerPorts } from '../../shared/domain/history-action-ports.ts';
import type { CustomerHistoryPorts, HistoricalOrderCandidate } from '../../shared/domain/history-ports.ts';
import type { CustomerHistorySubject } from '../../shared/domain/record-visibility-contracts.ts';
import type { RepeatOrderCartLineResult } from '../../shared/domain/history-action-contracts.ts';
import { handleRepeatRetailOrder } from '../../src/actions/history-action-support.ts';

const originalCompositionRevision = 'a'.repeat(64);
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const principalId = '33333333-3333-4333-8333-333333333333';
const now = '2026-09-09T10:00:00.000Z';
const retailProfileRef = {
  moduleId: 'commerce.customer-context' as const,
  resourceId: 'retail-profile-1',
  resourceType: 'commerce.customer-context.retail-customer-profile' as const,
  tenantId,
};
const counterpartyProfileRef = {
  moduleId: 'commerce.customer-context' as const,
  resourceId: 'counterparty-profile-1',
  resourceType: 'commerce.customer-context.counterparty-purchasing-profile' as const,
  tenantId,
};
const counterpartyRef = {
  moduleId: 'party.registry' as const,
  resourceId: 'counterparty-1',
  resourceType: 'party.registry.counterparty' as const,
  tenantId,
};
const orderRef = {
  moduleId: 'commerce.order',
  resourceId: 'order-1',
  resourceType: 'commerce.order.order',
  tenantId,
};
const cartRef = {
  moduleId: 'commerce.cart',
  resourceId: 'new-cart-1',
  resourceType: 'commerce.cart.cart',
  tenantId,
};
const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const historicalLine = (productId: string, value: string, sourceLineRef: string) => ({
  catalogSelection: {
    configuration: { kind: 'NONE' as const },
    productRef: catalogRef('commerce.catalog.product', productId),
    variantKind: 'ATOMIC' as const,
    variantRef: catalogRef('commerce.catalog.variant', `${productId}-variant`),
  },
  requestedQuantity: {
    unitRef: catalogRef('commerce.catalog.unit', 'piece'),
    value,
  },
  sourceLineRef,
});
const cartLines = [
  { cartLineRef: 'new-cart-1:line-1', outcome: 'ADDED', sourceLineRef: 'line-1' },
  { outcome: 'SKIPPED', reason: 'PRODUCT_NOT_SELLABLE', sourceLineRef: 'line-2' },
] satisfies readonly [RepeatOrderCartLineResult, RepeatOrderCartLineResult];
const scope = {
  authMethod: 'system' as const,
  correlationId: 'history-action-test',
  legalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: 'storefront-1',
};

const makeOrder = (subject: CustomerHistorySubject): HistoricalOrderCandidate => ({
  acceptedAt: '2026-09-01T08:30:00.000Z',
  displayLabel: 'Order 1',
  freshness: { observedAt: now, sourceRevision: 'order-r1', status: 'CURRENT' },
  lines: [historicalLine('product-1', '2', 'line-1'), historicalLine('product-2', '3', 'line-2')],
  orderRef,
  subject,
  submittedByPrincipalId: principalId,
});

const recordTypeFieldAllowlist = {
  detail: ['accepted-currency'],
  download: [],
  list: ['acceptedAt', 'displayLabel', 'freshness', 'occurredAt', 'orderRef', 'recordKind', 'recordRef'],
} as const;
const recordTypeFieldContracts = {
  detail: { name: 'customer-order-history.detail', version: '1' },
  download: null,
  list: { name: 'customer-history.summary', version: '1' },
} as const;
const recordTypeFreshnessPolicy = {
  detail: 'AUTHORITATIVE_CURRENT',
  download: 'AUTHORITATIVE_CURRENT',
  listMaxAgeMilliseconds: 86_400_000,
} as const;

const makePorts = (subject: CustomerHistorySubject): CustomerHistoryPorts => {
  const order = makeOrder(subject);
  return {
    access: {
      counterparty: () =>
        Effect.succeed({
          access: 'CURRENT',
          archivePermission: 'CURRENT',
          historyPermission: 'counterparty.history.read_own',
          policy: 'ALLOWED',
          purchasePermission: 'CURRENT',
        }),
      retail: () =>
        Effect.succeed({
          archivePermission: 'CURRENT',
          binding: 'CURRENT',
          historyPermission: 'CURRENT',
          policy: 'ALLOWED',
          repeatPermission: 'CURRENT',
        }),
    },
    archiveSources: [],
    cart: {
      prepareLine: (_subject, line) =>
        Effect.succeed(
          line.catalogSelection.productRef.resourceId === 'product-1'
            ? {
                catalogSelection: line.catalogSelection,
                requestedQuantity: line.requestedQuantity,
                sourceLineRef: line.sourceLineRef,
                status: 'REPEATABLE' as const,
              }
            : {
                reason: 'PRODUCT_NOT_SELLABLE' as const,
                requestedQuantity: line.requestedQuantity,
                sourceLineRef: line.sourceLineRef,
                status: 'SKIPPED' as const,
              },
        ),
    },
    counterpartyProfiles: { current: () => Effect.succeed('CURRENT') },
    orders: {
      getCustomerFacingDetail: () => Effect.succeed({ outcome: 'NOT_FOUND' as const }),
      getForHistoryDetailAuthorization: () => Effect.succeed({ outcome: 'FOUND' as const, value: order }),
      getForRepeat: () => Effect.succeed({ outcome: 'FOUND' as const, value: order }),
      listCounterparty: () => Effect.succeed([order]),
      listRetail: () => Effect.succeed([order]),
    },
    recordTypes: {
      get: ({ ownerModuleId, resourceType }) =>
        Effect.succeed({
          additionalBusinessPolicies: ['commerce.order.customer-visibility.v1'],
          callerPermissions: ['retail.history.read', 'counterparty.history.read_own', 'counterparty.history.read_all'],
          canonicalOwnerModuleId: ownerModuleId,
          canonicalResourceType: resourceType,
          customerContextRelationship: 'RETAIL_OR_COUNTERPARTY' as const,
          defaultVisibilityState: 'CUSTOMER_HIDDEN' as const,
          exportPolicy: { outcome: 'NOT_SUPPORTED' as const },
          fieldAllowlist: recordTypeFieldAllowlist,
          fieldContracts: recordTypeFieldContracts,
          freshnessPolicy: recordTypeFreshnessPolicy,
          migrationAndReconciliationPolicy: 'preserve exact historical customer references',
          partialFailurePolicy: 'OMIT_PROTECTED_CONTENT_AND_REPORT_TYPED_DEGRADATION' as const,
          retentionVisibilityRelationship: 'INDEPENDENT' as const,
          transitionContract: {
            actionKey: `${ownerModuleId}.change-customer-record-visibility`,
            eventTopic: `${ownerModuleId}.customer-record-visibility-changed.v1`,
            ownerModuleId,
          },
        }),
    },
    resources: { current: () => Effect.succeed('CURRENT') },
    visibility: {
      get: () =>
        Effect.succeed({
          fact: {
            decidedAt: now,
            effectiveFrom: now,
            evidenceRef: { ...orderRef, resourceId: 'visibility-1' },
            fieldSet: { name: 'customer-history.summary', version: '1' },
            freshness: 'CURRENT' as const,
            ownerModuleId: 'commerce.order',
            policyRevision: 'visibility-r1',
            reasonCode: 'ORDER_ACCEPTED_FOR_CUSTOMER',
            recordRef: orderRef,
            sourceRevision: 'visibility-r1',
            state: 'CUSTOMER_VISIBLE' as const,
            subject,
          },
          outcome: 'FOUND' as const,
        }),
    },
  };
};

const collectors = <A extends typeof repeatRetailOrderAction | typeof repeatCounterpartyOrderAction>(action: A) =>
  createActionCollector(
    action.descriptor.domainEvents,
    'commerce.customer-context',
    action.descriptor.accessEvidencePolicy,
    action.descriptor.auditEvidenceSchema,
  );

it('keeps native history collectors event-free and omits event emission from the consumed handler context', () => {
  const collector = collectors(repeatRetailOrderAction);
  const collectorIsEventFree: [Parameters<typeof collector.addDomainEvent>[0]] extends [never] ? true : false = true;
  const handlerHasNoEmitter: 'addDomainEvent' extends keyof Parameters<typeof handleRepeatRetailOrder>[1]
    ? false
    : true = true;
  expect([collectorIsEventFree, handlerHasNoEmitter]).toEqual([true, true]);
  for (const action of [repeatRetailOrderAction, repeatCounterpartyOrderAction]) {
    expect(action.descriptor.domainEvents).toEqual({});
  }
});

it('declares one scope-wide v2 capability and names the owner record instead of a permission target', () => {
  const retailPayload: RepeatRetailOrderPayload = {
    profileRef: retailProfileRef,
    sourceOrderRef: orderRef,
  };
  const counterpartyPayload: RepeatCounterpartyOrderPayload = {
    counterpartyRef,
    profileRef: counterpartyProfileRef,
    sourceOrderRef: orderRef,
    storefrontId: 'storefront-1',
  };
  // The v2 declaration gates each repeat capability; the owner facts name the Retail profile or the
  // counterparty whose own grant the overlay checks (O67-Q1, O70).
  expect(getActionOwnerFactsResolver(repeatRetailOrderAction)?.(retailPayload, scope)).toEqual({
    retailPermission: 'retail.repeat_order',
    retailProfileId: retailProfileRef.resourceId,
  });
  expect(getActionOwnerFactsResolver(repeatCounterpartyOrderAction)?.(counterpartyPayload, scope)).toEqual({
    counterpartyId: counterpartyRef.resourceId,
    storefrontId: 'storefront-1',
  });
  // Negative control: the codemod removed the per-record permission resolvers, so neither repeat
  // capability keeps a legacy target beside its declaration (O62.4, O67-Q1).
  for (const action of [repeatRetailOrderAction, repeatCounterpartyOrderAction]) {
    expect(action.descriptor.accessDeclaration?.selectors).toEqual([]);
  }
  expect(getActionOwnerPermissionTargetResolver(repeatRetailOrderAction)).toBeUndefined();
  expect(getActionOwnerPermissionTargetResolver(repeatCounterpartyOrderAction)).toBeUndefined();
  expect(getActionResourcePermissionTargetResolver(repeatRetailOrderAction)).toBeUndefined();
  expect(getActionResourcePermissionTargetResolver(repeatCounterpartyOrderAction)).toBeUndefined();
});

it.effect('creates a new Cart from only current repeatable intent and preserves line outcomes', () =>
  Effect.gen(function* repeatRetail() {
    const payload: RepeatRetailOrderPayload = {
      profileRef: retailProfileRef,
      sourceOrderRef: orderRef,
    };
    const collector = collectors(repeatRetailOrderAction);
    let ownerInput: unknown;
    const owners: HistoryActionOwnerPorts = {
      carts: {
        createFromHistoricalIntent: (input) => {
          ownerInput = input;
          return Effect.succeed({
            cartRef,
            cartRevision: 1,
            lines: cartLines,
            outcome: 'CREATED',
            repeatPurchaseIntentId: input.repeatPurchaseIntentId,
            sourceOrderRef: input.sourceOrderRef,
            subject: input.subject,
          });
        },
      },
    };
    const result = yield* handleRepeatRetailOrder(payload, {
      actionInvocationId: 'repeat-invocation-1',
      recordAuditEvidence: collector.recordAuditEvidence,
      recordDataAccess: collector.recordDataAccess,
      scope,
      services: {
        history: makePorts({ kind: 'RETAIL_PROFILE', profileRef: retailProfileRef }),
        now: Effect.succeed(now),
        owners,
      },
    });

    expect(result.outcome).toBe('CART_CREATED');
    expect(result.cartRef.resourceId).toBe('new-cart-1');
    expect(result.lines).toEqual(cartLines);
    expect(result.cartRevision).toBe(1);
    expect(ownerInput).toEqual({
      actionInvocationId: 'repeat-invocation-1',
      lines: [
        {
          catalogSelection: historicalLine('product-1', '2', 'line-1').catalogSelection,
          requestedQuantity: historicalLine('product-1', '2', 'line-1').requestedQuantity,
          sourceLineRef: 'line-1',
          status: 'REPEATABLE',
        },
        {
          reason: 'PRODUCT_NOT_SELLABLE',
          requestedQuantity: historicalLine('product-2', '3', 'line-2').requestedQuantity,
          sourceLineRef: 'line-2',
          status: 'SKIPPED',
        },
      ],
      repeatPurchaseIntentId: 'repeat-invocation-1',
      sourceOrderRef: orderRef,
      // The new Cart belongs to the trusted Storefront of the operation, for Retail as for a Buyer (#1976).
      storefrontId: 'storefront-1',
      subject: { kind: 'RETAIL_PROFILE', profileRef: retailProfileRef },
    });
    expect(ownerInput).not.toHaveProperty('price');
    expect(collector.snapshot().domainEvents).toHaveLength(0);
  }),
);

it.effect('reuses one repeat-purchase intent for retries and separates a later deliberate purchase', () =>
  Effect.gen(function* repeatIntentIdentity() {
    const payload: RepeatRetailOrderPayload = {
      profileRef: retailProfileRef,
      sourceOrderRef: orderRef,
    };
    const observedIntentIds: string[] = [];
    const run = (actionInvocationId: string) => {
      const collector = collectors(repeatRetailOrderAction);
      return handleRepeatRetailOrder(payload, {
        actionInvocationId,
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        scope,
        services: {
          history: makePorts({ kind: 'RETAIL_PROFILE', profileRef: retailProfileRef }),
          now: Effect.succeed(now),
          owners: {
            carts: {
              createFromHistoricalIntent: (input) => {
                observedIntentIds.push(input.repeatPurchaseIntentId);
                return Effect.succeed({
                  cartRef,
                  cartRevision: 1,
                  lines: cartLines,
                  outcome: 'CREATED',
                  repeatPurchaseIntentId: input.repeatPurchaseIntentId,
                  sourceOrderRef: input.sourceOrderRef,
                  subject: input.subject,
                });
              },
            },
          },
        },
      });
    };

    yield* run('repeat-intent-a');
    yield* run('repeat-intent-a');
    yield* run('repeat-intent-b');

    expect(observedIntentIds).toEqual(['repeat-intent-a', 'repeat-intent-a', 'repeat-intent-b']);
  }),
);

it.effect('rejects a Cart result bound to another repeat-purchase intent', () =>
  Effect.gen(function* misboundIntent() {
    const collector = collectors(repeatRetailOrderAction);
    const failure = yield* handleRepeatRetailOrder(
      { profileRef: retailProfileRef, sourceOrderRef: orderRef },
      {
        actionInvocationId: 'expected-repeat-intent',
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        scope,
        services: {
          history: makePorts({ kind: 'RETAIL_PROFILE', profileRef: retailProfileRef }),
          now: Effect.succeed(now),
          owners: {
            carts: {
              createFromHistoricalIntent: () =>
                Effect.succeed({
                  cartRef,
                  cartRevision: 1,
                  lines: cartLines,
                  outcome: 'ALREADY_CREATED',
                  repeatPurchaseIntentId: 'another-repeat-intent',
                  sourceOrderRef: orderRef,
                  subject: { kind: 'RETAIL_PROFILE', profileRef: retailProfileRef },
                }),
            },
          },
        },
      },
    ).pipe(Effect.flip);

    expect(Schema.is(HistoryActionUnavailable)(failure)).toBe(true);
  }),
);

const runMisboundCartResult = (binding: 'ORDER' | 'SUBJECT') => {
  const collector = collectors(repeatRetailOrderAction);
  return handleRepeatRetailOrder(
    { profileRef: retailProfileRef, sourceOrderRef: orderRef },
    {
      actionInvocationId: 'source-binding-intent',
      recordAuditEvidence: collector.recordAuditEvidence,
      recordDataAccess: collector.recordDataAccess,
      scope,
      services: {
        history: makePorts({ kind: 'RETAIL_PROFILE', profileRef: retailProfileRef }),
        now: Effect.succeed(now),
        owners: {
          carts: {
            createFromHistoricalIntent: (input) =>
              Effect.succeed({
                cartRef,
                cartRevision: 1,
                lines: cartLines,
                outcome: 'CREATED',
                repeatPurchaseIntentId: input.repeatPurchaseIntentId,
                sourceOrderRef:
                  binding === 'ORDER' ? { ...input.sourceOrderRef, resourceId: 'another-order' } : input.sourceOrderRef,
                subject:
                  binding === 'SUBJECT'
                    ? {
                        kind: 'RETAIL_PROFILE',
                        profileRef: { ...retailProfileRef, resourceId: 'another-retail-profile' },
                      }
                    : input.subject,
              }),
          },
        },
      },
    },
  );
};

it.effect('rejects a Cart result bound to another source Order or purchasing subject', () =>
  Effect.gen(function* misboundSource() {
    expect(Schema.is(HistoryActionUnavailable)(yield* runMisboundCartResult('ORDER').pipe(Effect.flip))).toBe(true);
    expect(Schema.is(HistoryActionUnavailable)(yield* runMisboundCartResult('SUBJECT').pipe(Effect.flip))).toBe(true);
  }),
);

it.effect('rejects Cart outcomes that add a non-repeatable line or hide a changed selection', () =>
  Effect.gen(function* invalidCartLineOutcome() {
    const payload: RepeatRetailOrderPayload = {
      profileRef: retailProfileRef,
      sourceOrderRef: orderRef,
    };
    const run = (lines: readonly RepeatOrderCartLineResult[]) => {
      const collector = collectors(repeatRetailOrderAction);
      return handleRepeatRetailOrder(payload, {
        actionInvocationId: 'line-outcome-intent',
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        scope,
        services: {
          history: makePorts({ kind: 'RETAIL_PROFILE', profileRef: retailProfileRef }),
          now: Effect.succeed(now),
          owners: {
            carts: {
              createFromHistoricalIntent: (input) =>
                Effect.succeed({
                  cartRef,
                  cartRevision: 1,
                  lines,
                  outcome: 'CREATED',
                  repeatPurchaseIntentId: input.repeatPurchaseIntentId,
                  sourceOrderRef: input.sourceOrderRef,
                  subject: input.subject,
                }),
            },
          },
        },
      });
    };

    const addedSkippedLine = yield* run([
      cartLines[0],
      { cartLineRef: 'new-cart-1:line-2', outcome: 'ADDED', sourceLineRef: 'line-2' },
    ]).pipe(Effect.flip);
    const changedLine = yield* run([
      {
        cartLineRef: 'new-cart-1:line-1',
        changeReason: 'selection substituted',
        outcome: 'CHANGED',
        // Not the quantity the customer's Order held: a substitution without Quantity Normalization evidence.
        requestedQuantity: {
          amount: '9',
          unitRef: historicalLine('product-1', '2', 'line-1').requestedQuantity.unitRef,
        },
        resultingQuantity: {
          amount: '10',
          unitRef: historicalLine('product-1', '2', 'line-1').requestedQuantity.unitRef,
        },
        sourceLineRef: 'line-1',
      },
      cartLines[1],
    ]).pipe(Effect.flip);

    expect(Schema.is(HistoryActionUnavailable)(addedSkippedLine)).toBe(true);
    expect(Schema.is(HistoryActionUnavailable)(changedLine)).toBe(true);
  }),
);

it.effect('fails closed for cross-tenant and wrong-type Cart ResourceRefs', () =>
  Effect.gen(function* misboundCart() {
    const payload: RepeatRetailOrderPayload = {
      profileRef: retailProfileRef,
      sourceOrderRef: orderRef,
    };
    const malformedCartRefs = [
      {
        ...cartRef,
        tenantId: '44444444-4444-4444-8444-444444444444',
      },
      {
        ...cartRef,
        moduleId: 'commerce.order',
      },
      {
        ...cartRef,
        resourceType: 'commerce.cart.checkout',
      },
    ];

    for (const [index, returnedCartRef] of malformedCartRefs.entries()) {
      const collector = collectors(repeatRetailOrderAction);
      const failure = yield* handleRepeatRetailOrder(payload, {
        actionInvocationId: `misbound-cart-${index}`,
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        scope,
        services: {
          history: makePorts({ kind: 'RETAIL_PROFILE', profileRef: retailProfileRef }),
          now: Effect.succeed(now),
          owners: {
            carts: {
              createFromHistoricalIntent: (input) =>
                Effect.succeed({
                  cartRef: returnedCartRef,
                  cartRevision: 1,
                  lines: cartLines,
                  outcome: 'CREATED',
                  repeatPurchaseIntentId: input.repeatPurchaseIntentId,
                  sourceOrderRef: input.sourceOrderRef,
                  subject: input.subject,
                }),
            },
          },
        },
      }).pipe(Effect.flip);

      expect(Schema.is(HistoryActionUnavailable)(failure)).toBe(true);
      expect(collector.snapshot().auditEvidence).toEqual({});
    }
  }),
);

it.effect('returns typed repeat failures for conflict, empty intent, and owner outage', () =>
  Effect.gen(function* repeatFailures() {
    const payload: RepeatRetailOrderPayload = {
      profileRef: retailProfileRef,
      sourceOrderRef: orderRef,
    };
    const run = (history: CustomerHistoryPorts, carts: HistoryActionOwnerPorts['carts']) => {
      const collector = collectors(repeatRetailOrderAction);
      return getActionHandler(repeatRetailOrderAction)(payload, {
        actionInvocationId: 'repeat-failure-invocation',
        addDomainEvent: collector.addDomainEvent,
        addOutboxMessage: collector.addOutboxMessage,
        compositionRevision: originalCompositionRevision,
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        scope,
        services: {
          history,
          now: Effect.succeed(now),
          owners: { carts },
        },
      });
    };
    const ports = makePorts({ kind: 'RETAIL_PROFILE', profileRef: retailProfileRef });
    const conflict = yield* run(ports, {
      createFromHistoricalIntent: () => Effect.succeed({ outcome: 'CONFLICT' }),
    }).pipe(Effect.flip);
    expect(Schema.is(RepeatOrderConflict)(conflict)).toBe(true);

    const noLines = yield* run(
      {
        ...ports,
        cart: {
          prepareLine: (_subject, line) =>
            Effect.succeed({
              reason: 'PRODUCT_NOT_SELLABLE',
              requestedQuantity: line.requestedQuantity,
              sourceLineRef: line.sourceLineRef,
              status: 'SKIPPED',
            }),
        },
      },
      {
        createFromHistoricalIntent: (input) =>
          Effect.succeed({
            cartRef,
            cartRevision: 1,
            lines: cartLines,
            outcome: 'CREATED',
            repeatPurchaseIntentId: input.repeatPurchaseIntentId,
            sourceOrderRef: input.sourceOrderRef,
            subject: input.subject,
          }),
      },
    ).pipe(Effect.flip);
    expect(Schema.is(RepeatOrderNoRepeatableLines)(noLines)).toBe(true);

    const unavailable = yield* run(ports, {
      createFromHistoricalIntent: () =>
        Effect.fail(
          new HistoryActionUnavailable({
            code: 'history_action_unavailable',
            ownerModuleId: 'commerce.cart',
            reason: 'Cart owner unavailable',
          }),
        ),
    }).pipe(Effect.flip);
    expect(Schema.is(HistoryActionUnavailable)(unavailable)).toBe(true);
    if (Schema.is(HistoryActionUnavailable)(unavailable)) {
      expect(unavailable.ownerModuleId).toBe('commerce.cart');
    }
  }),
);

it.effect('rejects untrusted Storefront and mismatched Counterparty profile before owner reads', () =>
  Effect.gen(function* counterpartyTrust() {
    const payload: RepeatCounterpartyOrderPayload = {
      counterpartyRef,
      profileRef: counterpartyProfileRef,
      sourceOrderRef: orderRef,
      storefrontId: 'storefront-request',
    };
    const collector = createActionCollector(
      repeatCounterpartyOrderAction.descriptor.domainEvents,
      'commerce.customer-context',
      repeatCounterpartyOrderAction.descriptor.accessEvidencePolicy,
      repeatCounterpartyOrderAction.descriptor.auditEvidenceSchema,
    );
    let associationCalls = 0;
    const ports = makePorts({
      counterpartyRef,
      kind: 'COUNTERPARTY',
      profileRef: counterpartyProfileRef,
    });
    const guardedPorts: CustomerHistoryPorts = {
      ...ports,
      counterpartyProfiles: {
        current: () => {
          associationCalls += 1;
          return Effect.succeed('ABSENT');
        },
      },
    };
    const run = (trustedStorefrontId?: string) =>
      getActionHandler(repeatCounterpartyOrderAction)(payload, {
        actionInvocationId: 'counterparty-trust-invocation',
        addDomainEvent: collector.addDomainEvent,
        addOutboxMessage: collector.addOutboxMessage,
        compositionRevision: originalCompositionRevision,
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        scope: trustedStorefrontId === undefined ? scope : { ...scope, trustedStorefrontId },
        services: {
          history: guardedPorts,
          now: Effect.succeed(now),
          owners: {
            carts: {
              createFromHistoricalIntent: (input) =>
                Effect.succeed({
                  cartRef,
                  cartRevision: 1,
                  lines: cartLines,
                  outcome: 'CREATED',
                  repeatPurchaseIntentId: input.repeatPurchaseIntentId,
                  sourceOrderRef: input.sourceOrderRef,
                  subject: input.subject,
                }),
            },
          },
        },
      });

    expect(Schema.is(RepeatOrderConflict)(yield* run().pipe(Effect.flip))).toBe(true);
    expect(Schema.is(RepeatOrderConflict)(yield* run('storefront-other').pipe(Effect.flip))).toBe(true);
    expect(associationCalls).toBe(0);

    expect(Schema.is(RepeatOrderConflict)(yield* run('storefront-request').pipe(Effect.flip))).toBe(true);
    expect(associationCalls).toBe(1);
  }),
);

const isUnavailable = Schema.is(HistoryActionUnavailable);
const retailPayload: RepeatRetailOrderPayload = { profileRef: retailProfileRef, sourceOrderRef: orderRef };
const retailContext = (
  owners: HistoryActionOwnerPorts,
  history = makePorts({ kind: 'RETAIL_PROFILE', profileRef: retailProfileRef }),
  repeatScope: Parameters<typeof handleRepeatRetailOrder>[1]['scope'] = scope,
) => {
  const collector = collectors(repeatRetailOrderAction);
  return {
    actionInvocationId: 'repeat-invocation-2',
    recordAuditEvidence: collector.recordAuditEvidence,
    recordDataAccess: collector.recordDataAccess,
    scope: repeatScope,
    services: { history, now: Effect.succeed(now), owners },
  };
};
const cartOwner = (
  lines: readonly RepeatOrderCartLineResult[],
  extra: { closedCart?: { cartRef: typeof cartRef; revision: number } } = {},
) =>
  ({
    carts: {
      createFromHistoricalIntent: (input) =>
        Effect.succeed({
          cartRef,
          cartRevision: 4,
          ...extra,
          lines,
          outcome: 'CREATED',
          repeatPurchaseIntentId: input.repeatPurchaseIntentId,
          sourceOrderRef: input.sourceOrderRef,
          subject: input.subject,
        }),
    },
  }) satisfies HistoryActionOwnerPorts;

const { unitRef: pieceUnitRef } = historicalLine('product-1', '2', 'line-1').requestedQuantity;
const changed = (requestedAmount: string, resultingAmount: string): RepeatOrderCartLineResult => ({
  cartLineRef: 'new-cart-1:line-1',
  changeReason: 'rounded to the physical multiple',
  outcome: 'CHANGED',
  requestedQuantity: { amount: requestedAmount, unitRef: pieceUnitRef },
  resultingQuantity: { amount: resultingAmount, unitRef: pieceUnitRef },
  sourceLineRef: 'line-1',
});
const runWithLine = (line: RepeatOrderCartLineResult) =>
  handleRepeatRetailOrder(retailPayload, retailContext(cartOwner([line, cartLines[1]])));

it.effect(
  'admits a changed line only with the Catalog Quantity Normalization of the historical quantity, both quantities shown',
  () =>
    Effect.gen(function* evidencedChange() {
      const accepted = yield* runWithLine(changed('2', '2.5'));
      expect(accepted.lines[0]).toMatchObject({
        outcome: 'CHANGED',
        requestedQuantity: { amount: '2' },
        resultingQuantity: { amount: '2.5' },
      });
      // Another requested quantity than the Order held, or no actual change, is not Quantity Normalization.
      expect(Schema.is(HistoryActionUnavailable)(yield* runWithLine(changed('9', '10')).pipe(Effect.flip))).toBe(true);
      expect(Schema.is(HistoryActionUnavailable)(yield* runWithLine(changed('2', '2')).pipe(Effect.flip))).toBe(true);
    }),
);

const skipped = (reason: 'CURRENT_RULE_UNAVAILABLE' | 'PRODUCT_NOT_SELLABLE'): CustomerHistoryPorts => ({
  ...makePorts({ kind: 'RETAIL_PROFILE', profileRef: retailProfileRef }),
  cart: {
    prepareLine: (_subject, line) =>
      Effect.succeed({
        reason,
        requestedQuantity: line.requestedQuantity,
        sourceLineRef: line.sourceLineRef,
        status: 'SKIPPED' as const,
      }),
  },
});

it.effect('tells a rule outage from nothing to repeat, and a Cart owner that inserted nothing from a success', () =>
  Effect.gen(function* noRepeatable() {
    const never = cartOwner([]);
    const outage = yield* handleRepeatRetailOrder(
      retailPayload,
      retailContext(never, skipped('CURRENT_RULE_UNAVAILABLE')),
    ).pipe(Effect.flip);
    expect(Schema.is(HistoryActionUnavailable)(outage)).toBe(true);
    const nothing = yield* handleRepeatRetailOrder(
      retailPayload,
      retailContext(never, skipped('PRODUCT_NOT_SELLABLE')),
    ).pipe(Effect.flip);
    expect(Schema.is(RepeatOrderNoRepeatableLines)(nothing)).toBe(true);
    // The owner dropped the last candidate after the last check: the explicit outcome says nothing was written.
    const dropped = yield* handleRepeatRetailOrder(
      retailPayload,
      retailContext({ carts: { createFromHistoricalIntent: () => Effect.succeed({ outcome: 'NOTHING_INSERTED' }) } }),
    ).pipe(Effect.flip);
    expect(Schema.is(RepeatOrderNoRepeatableLines)(dropped)).toBe(true);
    expect(dropped.reason).not.toContain('unchanged');
    // A Cart reported as made with no inserted line contradicts itself: it is not believed.
    const contradiction = yield* handleRepeatRetailOrder(
      retailPayload,
      retailContext(
        cartOwner([
          { outcome: 'SKIPPED', reason: 'PRODUCT_NOT_SELLABLE', sourceLineRef: 'line-1' },
          { outcome: 'SKIPPED', reason: 'PRODUCT_NOT_SELLABLE', sourceLineRef: 'line-2' },
        ]),
      ),
    ).pipe(Effect.flip);
    expect(Schema.is(HistoryActionUnavailable)(contradiction)).toBe(true);
  }),
);

it.effect(
  'passes the confirmed replacement of the exact OPEN Cart and returns the new Cart revision and the closed Cart',
  () =>
    Effect.gen(function* replacement() {
      let ownerInput: Parameters<HistoryActionOwnerPorts['carts']['createFromHistoricalIntent']>[0] | undefined;
      const replace = { cartRef: { ...cartRef, resourceId: 'old-cart' }, revision: 7 };
      const base = cartOwner(cartLines, { closedCart: replace });
      const result = yield* handleRepeatRetailOrder(
        { ...retailPayload, replaceOpenCart: replace },
        retailContext({
          carts: {
            createFromHistoricalIntent: (input) => {
              ownerInput = input;
              return base.carts.createFromHistoricalIntent(input);
            },
          },
        }),
      );
      expect(ownerInput?.replaceOpenCart).toStrictEqual(replace);
      expect(result.closedCart).toStrictEqual(replace);
      expect(result.cartRevision).toBe(4);
      // Without a confirmed replacement none is asked for.
      const plain = cartOwner(cartLines);
      yield* handleRepeatRetailOrder(
        retailPayload,
        retailContext({
          carts: {
            createFromHistoricalIntent: (input) => {
              ownerInput = input;
              return plain.carts.createFromHistoricalIntent(input);
            },
          },
        }),
      );
      expect(ownerInput).not.toHaveProperty('replaceOpenCart');
    }),
);

it.effect('refuses a replacement that is not a Cart of the trusted Tenant and of the Cart owner', () =>
  Effect.gen(function* untrustedReplacement() {
    const owner = cartOwner(cartLines);
    for (const cartRefOfReplacement of [
      { ...cartRef, tenantId: '44444444-4444-4444-8444-444444444444' },
      { ...cartRef, moduleId: 'commerce.catalog' },
      { ...cartRef, resourceType: 'commerce.cart.cart-line' },
    ]) {
      const failure = yield* handleRepeatRetailOrder(
        { ...retailPayload, replaceOpenCart: { cartRef: cartRefOfReplacement, revision: 1 } },
        retailContext(owner),
      ).pipe(Effect.flip);
      expect(Schema.is(RepeatOrderConflict)(failure)).toBe(true);
    }
  }),
);

it.effect('fails when the Cart owner closed another Cart or revision than the one the customer confirmed', () =>
  Effect.gen(function* closedOther() {
    const confirmed = { cartRef: { ...cartRef, resourceId: 'old-cart' }, revision: 7 };
    const runWith = (closed: { cartRef: typeof cartRef; revision: number } | 'NONE', asked = true) =>
      handleRepeatRetailOrder(
        asked ? { ...retailPayload, replaceOpenCart: confirmed } : retailPayload,
        retailContext(cartOwner(cartLines, closed === 'NONE' ? {} : { closedCart: closed })),
      ).pipe(Effect.flip);
    expect(isUnavailable(yield* runWith({ cartRef: { ...cartRef, resourceId: 'another-cart' }, revision: 7 }))).toBe(
      true,
    );
    expect(isUnavailable(yield* runWith({ ...confirmed, revision: 8 }))).toBe(true);
    // A confirmed replacement the owner did not close, and a close nobody confirmed.
    expect(isUnavailable(yield* runWith('NONE'))).toBe(true);
    expect(isUnavailable(yield* runWith(confirmed, false))).toBe(true);
  }),
);

it.effect('compares the requested quantity of a changed line as an exact decimal and checks the resulting Unit', () =>
  Effect.gen(function* decimalEvidence() {
    // '2.0' is the historical '2'; a text comparison would refuse it.
    expect((yield* runWithLine(changed('2.00', '2.5'))).lines[0]).toMatchObject({ outcome: 'CHANGED' });
    expect(isUnavailable(yield* runWithLine(changed('2', '2.0')).pipe(Effect.flip))).toBe(true);
    expect(isUnavailable(yield* runWithLine(changed('2', 'many')).pipe(Effect.flip))).toBe(true);
    const otherUnit = {
      ...changed('2', '2.5'),
      resultingQuantity: { amount: '2.5', unitRef: { ...pieceUnitRef, moduleId: 'commerce.cart' } },
    };
    expect(isUnavailable(yield* runWithLine(otherUnit).pipe(Effect.flip))).toBe(true);
  }),
);

it.effect('prepares no Cart for Retail without the trusted Storefront', () =>
  Effect.gen(function* noStorefront() {
    const { trustedStorefrontId: _omitted, ...withoutStorefront } = scope;
    const failure = yield* handleRepeatRetailOrder(
      retailPayload,
      retailContext(
        cartOwner(cartLines),
        makePorts({ kind: 'RETAIL_PROFILE', profileRef: retailProfileRef }),
        withoutStorefront,
      ),
    ).pipe(Effect.flip);
    expect(Schema.is(RepeatOrderConflict)(failure)).toBe(true);
  }),
);
