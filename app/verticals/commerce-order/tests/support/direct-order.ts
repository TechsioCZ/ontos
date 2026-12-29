import { ReceiveOrderSubmissionPayloadSchema } from '../../shared/actions/receive-order-submission.ts';
import { AcceptedCommercialSchema } from '../../shared/domain/accepted-commercial.ts';
import { AcceptedPurchaseSchema } from '../../shared/domain/accepted-purchase.ts';
import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
import { CommitDirectSchema, DirectBindingSchema, DirectBundleSchema } from '../../shared/domain/direct-order.ts';
import type { DirectBundle } from '../../shared/domain/direct-order.ts';
import { confirmedIntentOf, directBundleHash } from '../../src/services/direct-order-persistence.ts';
import { acceptedPurchase } from './accepted-purchase.ts';
import { commercialScenario } from './accepted-commercial.ts';
import { PricingAcceptedOrderHandoffWireSchema } from '@app/pricing-contracts/domain/accepted-order-handoff';
import { acceptedPricing, promotionQuotation, quotationHandoff } from './accepted-pricing.ts';

const quotedPurchase = (
  base: ReturnType<typeof acceptedPurchase>,
  quotation: ReturnType<typeof promotionQuotation>,
) => {
  const { binding, quotedResult } = quotation;
  const [item] = binding.lines;
  if (!item) {
    throw new Error('Missing quoted line');
  }
  const [line] = base.lines;
  const productId = item.selection.productRef.resourceId;
  const variantId = item.selection.variantRef.resourceId;
  const { principalId } = quotedResult.decision.purchasingContext.actor;
  const profileId = binding.subject.subjectRef.resourceId;
  const buyer = { ...base.buyer, principalId, profileId };
  return Schema.decodeUnknownSync(Schema.toType(AcceptedPurchaseSchema))({
    ...base,
    authority: { ...base.authority, buyer },
    buyer,
    confirmation: { ...base.confirmation, recipientId: principalId },
    deliveryDestination: { ...base.deliveryDestination, profileId },
    invoiceRecipient: { ...base.invoiceRecipient, profileId },
    lines: [
      {
        ...line,
        membership: { ...line.membership, productId, productRevision: 1, variantId },
        occurrenceId: item.occurrenceId,
        product: { ...line.product, id: productId, revision: 1 },
        unit: item.quantity.unitRef.resourceId,
        variant: { ...line.variant, id: variantId },
      },
    ],
    market: { ...base.market, id: binding.commercialScope.marketId },
  });
};

const cuts = (base: ReturnType<typeof acceptedPurchase>) => {
  const [line] = base.lines;
  const definition = { ...line.product, id: 'cut', kind: 'ConfigurationDefinition' };
  return ['1', '2', '1'].map((value, index) => ({
    ...line,
    configuration: [{ choiceKey: 'length', definition, unit: 'm', value }],
    lineId: `line-${index + 1}`,
    occurrenceId: `occurrence-${index + 1}`,
    selectionId: `selection-${value}`,
  }));
};

const mixedLines = (base: ReturnType<typeof acceptedPurchase>) => {
  const [line] = base.lines;
  const ref = (kind: string) => ({ ...line.product, id: kind, kind });
  return [
    {
      ...line,
      name: 'Látka',
      normalization: { quantity: '125', rule: ref('QuantityRule'), unit: 'cm' },
      quantity: '1.25',
      unit: 'm',
    },
    {
      ...line,
      lineId: 'line-2',
      membership: {
        ...line.membership,
        evidence: { ...line.membership.evidence, id: 'membership-2' },
        productId: 'product-2',
        variantId: 'variant-2',
      },
      name: 'Sada',
      occurrenceId: 'occurrence-2',
      packageOption: { content: ref('PackageContent'), option: ref('PackageOption'), quantity: '2', unit: 'pcs' },
      product: { ...line.product, id: 'product-2' },
      selectionId: 'selection-2',
      set: {
        components: [
          { membership: line.membership, product: line.product, quantity: '0.5', unit: 'm', variant: line.variant },
        ],
        composition: ref('SetComposition'),
      },
      variant: { ...line.variant, id: 'variant-2' },
    },
  ];
};

type Scenario = Exclude<Parameters<typeof commercialScenario>[1], 'centDown' | 'centUp' | 'nonpayer'> | 'invoice';
const commercialFor = Effect.fn('DirectOrderTest.commercial')(function* commercialFor(
  purchase: ReturnType<typeof acceptedPurchase>,
  scenario: Scenario,
  orderCommitmentTime: string,
) {
  const current = commercialScenario(purchase, scenario === 'invoice' ? 'card' : scenario, orderCommitmentTime);
  const original = current.payment.resolution;
  return scenario === 'invoice' && 'definition' in original
    ? yield* Schema.decodeUnknownEffect(Schema.toType(AcceptedCommercialSchema))({
        ...current,
        payment: {
          ...current.payment,
          method: 'DEFERRED_INVOICE',
          methodRef: 'invoice',
          name: 'Faktura',
          resolution: {
            ...original,
            definition: {
              ...original.definition,
              code: 'NET30',
              compatibilityId: 'net30',
              name: '30 dní',
              semantics: {
                calculationRuleVersion: 2,
                calendarRule: 'CALENDAR_DAYS',
                days: 30,
                dueDateAnchor: 'INVOICE_ISSUE_DATE',
                kind: 'NET_DAYS',
              },
            },
          },
        },
      })
    : current;
});
const linesFor = (base: ReturnType<typeof acceptedPurchase>, scenario: Scenario) => {
  if (scenario === 'cuts') {
    return cuts(base);
  }
  return scenario === 'NET' || scenario === 'GROSS' ? mixedLines(base) : base.lines;
};

export const directOrderInput = Effect.fn('DirectOrderTest.input')(function* directOrderInput(
  scope: OperationalScope,
  kind: 'GUEST' | 'RETAIL' | 'COUNTERPARTY' = 'GUEST',
  key = 'one',
  scenario: Scenario = 'card',
  channelId = 'channel-1',
) {
  const { legalEntityId, tenantId } = scope;
  if (legalEntityId === undefined) {
    return yield* Effect.fail('A seller is required');
  }
  const now = yield* DateTime.now;
  const at = (seconds: number) => DateTime.formatIso(DateTime.add(now, { seconds }));
  const orderCommitmentTime = at(-7);
  const submissionId = `submission-${key}`;
  const continuityId = `origin-${key}`;
  const quote = scenario === 'promotion' ? promotionQuotation() : undefined;
  const initial = acceptedPurchase(kind, { cartId: `cart-${key}`, legalEntityId, submissionId, tenantId });
  const base = quote === undefined ? initial : quotedPurchase(initial, quote);
  const purchase = yield* Schema.decodeUnknownEffect(Schema.toType(AcceptedPurchaseSchema))({
    ...base,
    authority: {
      ...base.authority,
      checkedAt: DateTime.subtract(now, { seconds: 4 }),
      expiresAt: DateTime.add(now, { minutes: 2 }),
      proof: { ...base.authority.proof, id: continuityId },
    },
    channel: { ...base.channel, id: quote?.binding.commercialScope.channelId ?? channelId },
    ...(scenario === 'cuts' && {
      deliveryDestination: {
        ...base.deliveryDestination,
        evidence: { ...base.deliveryDestination.evidence, kind: 'ORDER_ACCEPTANCE_NO_DELIVERY_V1' },
        result: 'DELIVERY_NOT_REQUIRED',
      },
    }),
    lines: linesFor(base, scenario),
    operationTime: DateTime.subtract(now, { seconds: 7 }),
  });
  const commercial = yield* commercialFor(purchase, scenario, orderCommitmentTime);
  const amountMinor = {
    card: 130_900,
    cuts: 24_200,
    free: 121_000,
    GROSS: 33_200,
    invoice: 130_900,
    NET: 34_851,
    promotion: 7260,
  }[scenario];
  const selections = purchase.lines.map(
    ({ occurrenceId, quantity, selectionId, selectionRevision, set, unit }, index) => ({
      components: set?.components,
      number: index + 1,
      quantity,
      selection: { occurrenceId, selectionId, selectionRevision },
      unit,
    }),
  );
  const bundle = yield* Schema.decodeUnknownEffect(Schema.toType(DirectBundleSchema))({
    bundleVersion: 'order-acceptance-bundle.v2',
    candidateHash: 'a'.repeat(64),
    candidateId: quote?.binding.candidateRef ?? purchase.cartId,
    commercial,
    ...(quote && {
      commercial: {
        ...commercial,
        pricing: {
          ...commercial.pricing,
          breakdown: quote.quotedResult.breakdown,
          promotionResultRef: 'promotion-proof-779',
        },
      },
      preparedPricing: {
        cartCandidateHash: 'a'.repeat(64),
        purchase: quote.binding,
        quotationRef: quote.quotationRef,
        validUntil: quote.validity.validUntil,
      },
    }),
    orderCommitmentTime,
    prospective: selections.map(({ number, selection }) => ({
      ...selection,
      assortmentRef: `eligibility-${number}`,
      availabilityRef: `availability-${number}`,
    })),
    purchase,
  });
  const attemptId = `attempt-${key}`;
  const bundleHash = yield* directBundleHash(bundle);
  const binding = yield* Schema.decodeUnknownEffect(DirectBindingSchema)({
    attemptId,
    bundleHash,
    bundleId: `bundle-${key}`,
    continuityId,
    legalEntityId,
    submissionId,
    tenantId,
  });
  const times = {
    attemptId,
    bundleHash,
    expiresAt: DateTime.add(now, { seconds: 60 }),
    issuedAt: DateTime.subtract(now, { seconds: 3 }),
    verifiedAt: DateTime.subtract(now, { seconds: 1 }),
  };
  const protection = {
    ...times,
    confirmationExpiresAt: DateTime.add(now, { seconds: 20 }),
    confirmationId: `confirmation-${key}`,
    confirmationIssuedAt: DateTime.subtract(now, { seconds: 5 }),
    issuer: 'commerce.inventory',
    kind: 'COMMITMENT_PROTECTION',
    proofId: `protection-${key}`,
    reservationId: `reservation-${key}`,
  };
  const { method, resolution } = commercial.payment;
  if (!('definition' in resolution)) {
    return yield* Effect.fail('A payment term is required');
  }
  const commit = yield* Schema.decodeUnknownEffect(Schema.toType(CommitDirectSchema))({
    authority: {
      ...times,
      decision: 'GRANTED',
      expectedRevision: 1,
      issuer: 'commerce.customer-context',
      proofId: 'purchase-revalidation',
      protectedThroughCommit: true,
      submissionProof: purchase.authority.proof,
    },
    binding,
    expectedRevision: 1,
    proofs: {
      binding,
      expectedRevision: 1,
      items: selections.map(({ components, number, quantity, selection, unit }) => ({
        ...selection,
        assortment: { ...times, issuer: 'commerce.assortment', kind: 'PURCHASE', proofId: `sale-${number}` },
        ...(components && {
          components: components.map(({ product, variant }, part) => ({
            ...times,
            issuer: 'commerce.assortment',
            kind: 'PURCHASE',
            productId: product.id,
            proofId: `sale-${number}-component-${part + 1}`,
            variantId: variant.id,
            variantRevision: variant.revision,
          })),
        }),
        // One Reservation, Confirmation and Protection cover every line of the Attempt (ADR-0026).
        inventory: { ...protection, quantity, unit },
      })),
      payment: {
        ...times,
        amountMinor,
        authorizationId: 'authorization-1',
        condition:
          scenario === 'invoice'
            ? { _tag: 'DEFERRED_NET_DAYS', entitlementEvidenceRef: 'terms-1', netDays: 30 }
            : {
                _tag: 'PREPAID_COLLECTION',
                collectOperationId: 'collect-1',
                coverageRevision: 2,
                coveredMinor: amountMinor,
              },
        currency: 'CZK',
        issuer: 'commerce.payment',
        method,
        orderCommitmentTime,
        proofId: 'payment-1',
        termId: resolution.definition.paymentTermRef.resourceId,
        termRevision: resolution.definition.semanticRevisionId,
      },
      pricing:
        quote === undefined
          ? acceptedPricing(bundle, binding)
          : yield* Schema.encodeEffect(PricingAcceptedOrderHandoffWireSchema)(quotationHandoff(quote, binding)),
      ...(quote && {
        promotion: {
          ...times,
          issuer: 'commerce.promotion',
          promotionResultRef: 'promotion-proof-779',
          proofId: 'promotion-use',
        },
      }),
      proofSetId: `proofs-${key}`,
      requestId: `request-${key}`,
      status: 'COMPLETE',
      version: 'order-commitment-proof-set.v2',
    },
    purchaseValue: commercial.purchaseValue,
  });
  return { commit, prepare: { binding, bundle } };
});

export const storedDirectEvidence = (commit: typeof CommitDirectSchema.Type, bundleHash: string) => ({
  authority: Schema.encodeSync(CommitDirectSchema.fields.authority)({ ...commit.authority, bundleHash }),
  expectedRevision: commit.expectedRevision,
  paymentAuthorizationId: commit.proofs.payment.authorizationId,
  proofSetId: commit.proofs.proofSetId,
  recordedBy: 'order-gate',
  requestId: commit.proofs.requestId,
  revision: commit.expectedRevision + 1,
  status: 'COMMITTED',
});

export const submissionFor = Effect.fn('OrderTest.submissionFor')(function* submissionFor(bundle: DirectBundle) {
  const intent = yield* confirmedIntentOf(bundle);
  return yield* Schema.decodeUnknownEffect(Schema.toType(ReceiveOrderSubmissionPayloadSchema))({
    reference: intent.submissionId,
    submission: {
      closingRevisionId: `closing-${intent.cartId}`,
      intent,
      reviewId: `review-${intent.cartId}`,
      sourceRevisionId: `source-${intent.cartId}`,
    },
  });
});
