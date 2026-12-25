import { AcceptedCommercialSchema } from '../../shared/domain/accepted-commercial.ts';
import { AcceptedPurchaseSchema } from '../../shared/domain/accepted-purchase.ts';
import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
import { CommitDirectSchema, DirectBindingSchema, DirectBundleSchema } from '../../shared/domain/direct-order.ts';
import { directBundleHash } from '../../src/services/direct-order-persistence.ts';
import { acceptedPurchase } from './accepted-purchase.ts';
import { commercialScenario } from './accepted-commercial.ts';
import { acceptedPricing } from './accepted-pricing.ts';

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

export const directOrderInput = Effect.fn('DirectOrderTest.input')(function* directOrderInput(
  scope: OperationalScope,
  kind: 'GUEST' | 'RETAIL' | 'COUNTERPARTY' = 'GUEST',
  key = 'one',
  scenario: 'card' | 'NET' | 'GROSS' | 'free' | 'invoice' = 'card',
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
  const base = acceptedPurchase(kind, { legalEntityId, submissionId, tenantId });
  const purchase = yield* Schema.decodeUnknownEffect(Schema.toType(AcceptedPurchaseSchema))({
    ...base,
    authority: {
      ...base.authority,
      checkedAt: DateTime.subtract(now, { seconds: 4 }),
      expiresAt: DateTime.add(now, { minutes: 2 }),
      proof: { ...base.authority.proof, id: continuityId },
    },
    channel: { ...base.channel, id: channelId },
    lines: scenario === 'NET' || scenario === 'GROSS' ? mixedLines(base) : base.lines,
    operationTime: DateTime.subtract(now, { seconds: 7 }),
  });
  const current = commercialScenario(purchase, scenario === 'invoice' ? 'card' : scenario, orderCommitmentTime);
  const original = current.payment.resolution;
  const commercial =
    scenario === 'invoice' && 'definition' in original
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
  const amountMinor = { card: 130_900, free: 121_000, GROSS: 33_200, invoice: 130_900, NET: 34_851 }[scenario];
  const selections = purchase.lines.map(
    ({ occurrenceId, quantity, selectionId, selectionRevision, set, unit }, index) => ({
      componentVariantIds: set?.components.map((part) => part.variant.id) ?? [],
      number: index + 1,
      quantity,
      selection: { occurrenceId, selectionId, selectionRevision },
      unit,
    }),
  );
  const bundle = yield* Schema.decodeUnknownEffect(Schema.toType(DirectBundleSchema))({
    bundleVersion: 'order-acceptance-bundle.v2',
    candidateHash: 'a'.repeat(64),
    candidateId: purchase.cartId,
    commercial,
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
      items: selections.map(({ componentVariantIds, number, quantity, selection, unit }) => ({
        ...selection,
        assortment: {
          ...times,
          componentVariantIds,
          issuer: 'commerce.assortment',
          kind: 'PURCHASE',
          proofId: `sale-${number}`,
        },
        inventory: {
          ...times,
          confirmationId: `confirmation-${number}`,
          issuer: 'commerce.inventory',
          kind: 'COMMITMENT_PROTECTION',
          proofId: `stock-${number}`,
          quantity,
          reservationId: `reservation-${number}`,
          unit,
        },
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
      pricing: acceptedPricing(bundle, binding),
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
