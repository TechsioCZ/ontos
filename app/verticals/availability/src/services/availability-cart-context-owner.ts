import { trustedNow } from '@app/core-runtime';
import type {
  PurchasePurposeContextEvidenceSchema,
  PurchasePurposeScope,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { DateTime, Effect, Schema } from 'effect';

import type { AvailabilityMaterialEvidence } from '../../shared/domain/availability-currentness.ts';
import type { AvailabilityPurchasingContextOwner } from '../../shared/domain/availability-purchasing-context-owner.ts';
import { AvailabilityPurchasingContextSchema } from '../../shared/domain/availability-subject.ts';
import { ownerFailures } from './availability-owner-failures.ts';

type VerifiedPurchaseContext = typeof PurchasePurposeContextEvidenceSchema.Type;
type DisplayContext = typeof AvailabilityPurchasingContextSchema.Type;

const { unverifiable } = ownerFailures('COMMERCE_PURCHASING_CONTEXT');

/**
 * The Commerce facts a display context and a verified purchase-purpose context both state must be the same ones: a
 * display context of another Tenant, company, Channel or Market than the context the purchase was verified in is not
 * the context of this purchase.
 */
export const sameCommerceScope = (display: DisplayContext, purchase: { readonly scope: PurchasePurposeScope }) => {
  const { verifiedScope } = display.contextVerification.evidence;
  return (
    verifiedScope.tenantId === purchase.scope.tenantId &&
    verifiedScope.legalEntityId === purchase.scope.sellingLegalEntityId &&
    verifiedScope.marketId === purchase.scope.marketId &&
    verifiedScope.channelId === purchase.scope.channelId
  );
};

/** What a purchase-purpose context states of itself: the facts Availability's evidence of it is made from. */
export type PurchaseContextFacts = Pick<VerifiedPurchaseContext, 'contextRef' | 'currentness' | 'scope'> & {
  readonly contextRevision: string;
};

/** The purchase-purpose context as the Availability material evidence of its owner. */
const purchaseContextEvidence = (facts: PurchaseContextFacts, requiredAt: string): AvailabilityMaterialEvidence => ({
  businessAt: requiredAt,
  contractRef: 'commerce.customer-context.api.verify-purchase-purpose-context@1',
  evidenceRef: facts.contextRef,
  invalidationConditions: ['PURCHASING_CONTEXT_EXPIRED', 'PURCHASING_CONTEXT_NO_LONGER_CURRENT'],
  observedAt: facts.currentness.evaluatedAt,
  owner: 'COMMERCE_PURCHASING_CONTEXT',
  sourceRevisionRefs: [facts.contextRevision],
  validFrom: facts.currentness.validFrom,
  validUntil: facts.currentness.validTo,
});

const decodeDisplay = Schema.decodeUnknownEffect(Schema.toType(AvailabilityPurchasingContextSchema));

/**
 * The same display context moved to the instant of the verification. Its currentness is not what is trusted here: the
 * purchase-purpose context is verified again at this use; the snapshot only restates the Channel, Market and Storefront
 * facts the Selection was decided in.
 */
const rebasedAt = (snapshot: DisplayContext, now: string) =>
  decodeDisplay({
    ...snapshot,
    contextVerification: {
      ...snapshot.contextVerification,
      evidence: {
        ...snapshot.contextVerification.evidence,
        currentness: { ...snapshot.contextVerification.evidence.currentness, evaluatedAt: now },
      },
      request: { ...snapshot.contextVerification.request, operationTime: now },
    },
  }).pipe(Effect.mapError(unverifiable));

/**
 * The purchasing context of one verification, from what Availability itself kept: the snapshot of the display context
 * and the purchase-purpose context the evidence was bound to, valid until the binding ends. Customer Context is not asked
 * again here; the Cart verifies the context with its owner itself.
 */
export const storedCartContextOwner = (
  snapshot: DisplayContext,
  stored: PurchaseContextFacts,
): AvailabilityPurchasingContextOwner => ({
  attest: ({ useBoundary }) =>
    Effect.succeed(
      sameCommerceScope(snapshot, stored)
        ? { _tag: 'CURRENT' as const, materialEvidence: purchaseContextEvidence(stored, useBoundary.requiredAt) }
        : { _tag: 'NOT_CURRENT' as const, reason: 'PURCHASING_CONTEXT_CHANGED' },
    ),
  resolve: () =>
    trustedNow.pipe(
      Effect.orDie,
      Effect.flatMap((now) => rebasedAt(snapshot, DateTime.formatIso(now))),
      Effect.flatMap((context) =>
        sameCommerceScope(context, stored)
          ? Effect.succeed(context)
          : Effect.fail(unverifiable('The kept context is not the context of the purchase')),
      ),
    ),
});
