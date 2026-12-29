import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { repeatRetailOrderAction } from '../../src/actions/repeat-retail-order.action.ts';
import type { RepeatRetailOrderPayload } from '../../src/actions/repeat-retail-order.action.ts';
import { handleRepeatRetailOrder } from '../../src/actions/history-action-support.ts';
import { repeatCartPreparationLive } from '../../src/integrations/repeat-cart-preparation.ts';
import { verifiedRepeatCartOwner } from '../../src/integrations/repeat-cart-owner-verified.ts';
import type { RepeatCartResult } from '../../shared/domain/history-action-contracts.ts';
import { HistoryRecordNotFound } from '../../shared/domain/history-errors.ts';
import { HistoryActionUnavailable } from '../../shared/domain/history-action-errors.ts';
import { unavailableCustomerHistoryPorts } from '../../shared/domain/history-ports.ts';
import type { CustomerHistoryPorts, HistoricalOrderCandidate } from '../../shared/domain/history-ports.ts';
import type { CustomerHistorySubject } from '../../shared/domain/record-visibility-contracts.ts';

/*
 * E29 #1976 (the product owner's decision on H3): Customer Context binds the Repeat Order Cart port to the verified
 * intent. It authorizes the customer's own Order (the Order history source is scripted at its typed port: Order has
 * published none, #336), hands its lines on as the purchase intent, relays nothing to the Cart, and records what the
 * Cart's own Action answered for this very repeat.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const principalId = '33333333-3333-4333-8333-333333333333';
const now = '2026-09-09T10:00:00.000Z';
const intentId = '44444444-4444-4444-8444-444444444444';
const retailProfileRef = {
  moduleId: 'commerce.customer-context' as const,
  resourceId: 'retail-profile-1',
  resourceType: 'commerce.customer-context.retail-customer-profile' as const,
  tenantId,
};
const otherProfileRef = { ...retailProfileRef, resourceId: 'retail-profile-2' };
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
  requestedQuantity: { unitRef: catalogRef('commerce.catalog.unit', 'piece'), value },
  sourceLineRef,
});
const scope = {
  authMethod: 'system' as const,
  correlationId: 'repeat-verified-owner-test',
  legalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: 'storefront-1',
};

const orderOf = (subject: CustomerHistorySubject): HistoricalOrderCandidate => ({
  acceptedAt: '2026-09-01T08:30:00.000Z',
  displayLabel: 'Order 1',
  freshness: { observedAt: now, sourceRevision: 'order-r1', status: 'CURRENT' },
  lines: [historicalLine('product-1', '2', 'line-1'), historicalLine('product-2', '3', 'line-2')],
  orderRef,
  subject,
  submittedByPrincipalId: principalId,
});

/** The Order source scripted at its typed port; every other owner port is the production binding. */
const portsOf = (subject: CustomerHistorySubject): CustomerHistoryPorts => {
  const order = orderOf(subject);
  return {
    ...unavailableCustomerHistoryPorts(),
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
    cart: repeatCartPreparationLive,
    orders: {
      ...unavailableCustomerHistoryPorts().orders,
      getForRepeat: () => Effect.succeed({ outcome: 'FOUND' as const, value: order }),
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
          fieldAllowlist: {
            detail: ['accepted-currency'],
            download: [],
            list: ['acceptedAt', 'displayLabel', 'freshness', 'occurredAt', 'orderRef', 'recordKind', 'recordRef'],
          },
          fieldContracts: {
            detail: { name: 'customer-order-history.detail', version: '1' },
            download: null,
            list: { name: 'customer-history.summary', version: '1' },
          },
          freshnessPolicy: {
            detail: 'AUTHORITATIVE_CURRENT',
            download: 'AUTHORITATIVE_CURRENT',
            listMaxAgeMilliseconds: 86_400_000,
          },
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

const cartResult = (overrides: Partial<RepeatCartResult> = {}): RepeatCartResult => ({
  cartRef,
  cartRevision: 1,
  lines: [
    { cartLineRef: 'new-cart-1:line-1', outcome: 'ADDED', sourceLineRef: 'line-1' },
    { outcome: 'SKIPPED', reason: 'NOT_PURCHASABLE', sourceLineRef: 'line-2' },
  ],
  outcome: 'CREATED',
  repeatPurchaseIntentId: intentId,
  ...overrides,
});

const run = (payload: RepeatRetailOrderPayload, profile = retailProfileRef) => {
  const collector = createActionCollector(
    repeatRetailOrderAction.descriptor.domainEvents,
    'commerce.customer-context',
    repeatRetailOrderAction.descriptor.accessEvidencePolicy,
    repeatRetailOrderAction.descriptor.auditEvidenceSchema,
  );
  return handleRepeatRetailOrder(payload, {
    actionInvocationId: 'repeat-invocation-1',
    recordAuditEvidence: collector.recordAuditEvidence,
    recordDataAccess: collector.recordDataAccess,
    scope,
    services: {
      history: portsOf({ kind: 'RETAIL_PROFILE', profileRef: profile }),
      now: Effect.succeed(now),
      owners: { carts: verifiedRepeatCartOwner },
    },
  }).pipe(Effect.map((result) => ({ audit: collector.snapshot(), result })));
};

it.effect('records the Cart result of this very repeat without any call to the Cart', () =>
  Effect.gen(function* recorded() {
    const { audit, result } = yield* run({
      cartResult: cartResult(),
      profileRef: retailProfileRef,
      repeatPurchaseIntentId: intentId,
      sourceOrderRef: orderRef,
    });
    expect(result).toMatchObject({ cartRef, cartRevision: 1, outcome: 'CART_CREATED', sourceOrderRef: orderRef });
    expect(result.lines.map((line) => [line.sourceLineRef, line.outcome])).toEqual([
      ['line-1', 'ADDED'],
      ['line-2', 'SKIPPED'],
    ]);
    expect(audit.domainEvents).toHaveLength(0);
  }),
);

it.effect('answers the same recorded Cart for the same repeat after a lost reply', () =>
  Effect.gen(function* replayed() {
    const payload: RepeatRetailOrderPayload = {
      cartResult: cartResult({ outcome: 'ALREADY_CREATED' }),
      profileRef: retailProfileRef,
      repeatPurchaseIntentId: intentId,
      sourceOrderRef: orderRef,
    };
    const { result } = yield* run(payload);
    expect(result).toMatchObject({ cartRef, outcome: 'CART_ALREADY_CREATED' });
  }),
);

it.effect(
  'records nothing without a Cart answer, for another repeat, another Order line set or an unconfirmed Cart',
  () =>
    Effect.gen(function* refused() {
      const base = { profileRef: retailProfileRef, repeatPurchaseIntentId: intentId, sourceOrderRef: orderRef };
      // no Cart answer in the request: the Cart is unavailable, never assumed created
      expect(yield* Effect.flip(run(base))).toBeInstanceOf(HistoryActionUnavailable);
      // an answer of another repeat is not this repeat's
      expect(
        yield* Effect.flip(
          run({ ...base, cartResult: cartResult({ repeatPurchaseIntentId: '55555555-5555-4555-8555-555555555555' }) }),
        ),
      ).toBeInstanceOf(HistoryActionUnavailable);
      // one outcome for every source line, and no line the Order never had
      expect(
        yield* Effect.flip(
          run({
            ...base,
            cartResult: cartResult({ lines: [{ cartLineRef: 'x', outcome: 'ADDED', sourceLineRef: 'line-1' }] }),
          }),
        ),
      ).toBeInstanceOf(HistoryActionUnavailable);
      // a Cart the customer did not confirm replacing is never reported closed
      expect(
        yield* Effect.flip(
          run({
            ...base,
            cartResult: cartResult({ closedCart: { cartRef: { ...cartRef, resourceId: 'other-cart' }, revision: 1 } }),
          }),
        ),
      ).toBeInstanceOf(HistoryActionUnavailable);
      // a changed line without the Catalog's quantities is no change
      expect(
        yield* Effect.flip(
          run({
            ...base,
            cartResult: cartResult({
              lines: [
                {
                  cartLineRef: 'x',
                  changeReason: 'QUANTITY_NORMALIZATION',
                  outcome: 'CHANGED',
                  requestedQuantity: { amount: '9', unitRef: catalogRef('commerce.catalog.unit', 'piece') },
                  resultingQuantity: { amount: '10', unitRef: catalogRef('commerce.catalog.unit', 'piece') },
                  sourceLineRef: 'line-1',
                },
                { outcome: 'SKIPPED', reason: 'NOT_PURCHASABLE', sourceLineRef: 'line-2' },
              ],
            }),
          }),
        ),
      ).toBeInstanceOf(HistoryActionUnavailable);
    }),
);

it.effect('refuses another customer’s Order before anything is recorded', () =>
  Effect.gen(function* foreign() {
    // the Order source states the Order for another profile: it is not found for this customer
    const failure = yield* Effect.flip(
      run(
        {
          cartResult: cartResult(),
          profileRef: otherProfileRef,
          repeatPurchaseIntentId: intentId,
          sourceOrderRef: orderRef,
        },
        retailProfileRef,
      ),
    );
    expect(failure).toBeInstanceOf(HistoryRecordNotFound);
  }),
);

it.effect('hands the Order lines on as the purchase intent: REPEATABLE with the exact historical selection', () =>
  Effect.gen(function* lines() {
    const prepared = yield* repeatCartPreparationLive.prepareLine(
      { kind: 'RETAIL_PROFILE', profileRef: retailProfileRef },
      historicalLine('product-1', '2', 'line-1'),
    );
    expect(prepared).toEqual({
      catalogSelection: historicalLine('product-1', '2', 'line-1').catalogSelection,
      requestedQuantity: historicalLine('product-1', '2', 'line-1').requestedQuantity,
      sourceLineRef: 'line-1',
      status: 'REPEATABLE',
    });
  }),
);
