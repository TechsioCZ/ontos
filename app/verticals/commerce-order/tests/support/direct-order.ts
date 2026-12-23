import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
import { CommitDirectSchema, DirectBindingSchema, DirectBundleSchema } from '../../shared/domain/direct-order.ts';
import { directBundleHash } from '../../src/services/direct-order-persistence.ts';
import { acceptedPurchase } from './accepted-purchase.ts';
import { commercialScenario } from './accepted-commercial.ts';
import { acceptedPricing } from './accepted-pricing.ts';

export const directOrderInput = Effect.fn('DirectOrderTest.input')(function* directOrderInput(
  scope: OperationalScope,
  kind: 'GUEST' | 'RETAIL' | 'COUNTERPARTY' = 'GUEST',
  key = 'one',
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
  const purchase = {
    ...base,
    authority: {
      ...base.authority,
      checkedAt: DateTime.subtract(now, { seconds: 4 }),
      expiresAt: DateTime.add(now, { minutes: 2 }),
      proof: { ...base.authority.proof, id: continuityId },
    },
    operationTime: DateTime.subtract(now, { seconds: 7 }),
  };
  const commercial = commercialScenario(purchase, 'card', orderCommitmentTime);
  const [line] = purchase.lines;
  const { occurrenceId, quantity, selectionId, selectionRevision, unit } = line;
  const selection = { occurrenceId, selectionId, selectionRevision };
  const bundle = yield* Schema.decodeUnknownEffect(Schema.toType(DirectBundleSchema))({
    bundleVersion: 'order-acceptance-bundle.v2',
    candidateHash: 'a'.repeat(64),
    candidateId: purchase.cartId,
    commercial,
    orderCommitmentTime,
    prospective: [{ ...selection, assortmentRef: 'eligibility-1', availabilityRef: 'availability-1' }],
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
    binding,
    expectedRevision: 1,
    proofs: {
      binding,
      expectedRevision: 1,
      items: [
        {
          ...selection,
          assortment: {
            ...times,
            componentVariantIds: [],
            issuer: 'commerce.assortment',
            kind: 'PURCHASE',
            proofId: 'sale-1',
          },
          inventory: {
            ...times,
            confirmationId: 'confirmation-1',
            issuer: 'commerce.inventory',
            kind: 'COMMITMENT_PROTECTION',
            proofId: 'stock-1',
            quantity,
            reservationId: 'reservation-1',
            unit,
          },
        },
      ],
      payment: {
        ...times,
        amountMinor: 130_900,
        authorizationId: 'authorization-1',
        condition: {
          _tag: 'PREPAID_COLLECTION',
          collectOperationId: 'collect-1',
          coverageRevision: 2,
          coveredMinor: 130_900,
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
