import { Effect, Match, Schema } from 'effect';
import {
  CollectionSelectionSchema,
  CollectionProofSchema,
  CollectionTargetSchema,
  CollectionUnavailable,
} from '../../shared/domain/collection.ts';
import type {
  CollectionSelection,
  CollectionProof,
  CollectionTarget,
  CollectionDecision,
  PaymentEvidence,
  PaymentCapabilityRequest,
  MerchantOptions,
} from '../../shared/domain/collection.ts';
import type { MethodConfiguration } from '../../shared/domain/configuration.ts';
import { PickupInstantSchema } from '../../shared/domain/pickup.ts';

const sameSelection = Schema.toEquivalence(CollectionSelectionSchema);
const sameTarget = Schema.toEquivalence(CollectionTargetSchema);
const denied = (selection: CollectionSelection, cause: 'STALE' | 'LIMIT' | 'DISABLED'): CollectionDecision => {
  if (selection.kind === 'MERCHANT') {
    const reasons = {
      DISABLED: 'COLLECTION_NOT_SUPPORTED',
      LIMIT: 'AMOUNT_OUTSIDE_COLLECTION_CONSTRAINTS',
      STALE: 'CAPABILITY_NOT_CURRENT',
    } as const;
    return { _tag: 'NOT_SUPPORTED', pickupCapabilityRef: selection.pickupCapabilityRef, reason: reasons[cause] };
  }
  const reasons = {
    DISABLED: 'OFFER_NOT_COD_CAPABLE',
    LIMIT: 'AMOUNT_OUTSIDE_COD_CONSTRAINTS',
    STALE: 'OFFER_NOT_CURRENT',
  } as const;
  return { _tag: 'NOT_SUPPORTED', deliveryOfferRef: selection.offerRef, reason: reasons[cause] };
};

const outsideLimits = (amount: number, proof: CollectionProof) =>
  amount < (proof.minimumMinor ?? 0) || amount > (proof.maximumMinor ?? Number.MAX_SAFE_INTEGER);
const configured = (selection: CollectionSelection, configuration?: MethodConfiguration) =>
  configuration === undefined ||
  (!configuration.method.prepaymentOnly &&
    (selection.kind !== 'MERCHANT' || configuration.merchantVariants?.includes(selection.variant) === true));
export const verifyCollection = (
  selection: CollectionSelection,
  proof: CollectionProof | undefined,
  now: number,
  configuration?: MethodConfiguration,
): CollectionDecision => {
  if (
    !Schema.is(PickupInstantSchema)(now) ||
    !Schema.is(CollectionSelectionSchema)(selection) ||
    !Schema.is(CollectionProofSchema)(proof)
  ) {
    return { _tag: 'UNAVAILABLE' };
  }
  const { authority, capabilityEvidenceRef, validFrom } = proof;
  const validUntil =
    configuration === undefined ? proof.validUntil : Math.min(proof.validUntil, configuration.method.validUntil);
  const merchant = selection.kind === 'MERCHANT';
  if (
    !sameSelection(selection, proof.selection) ||
    now < validFrom ||
    now >= validUntil ||
    (merchant && selection.pickupCapabilityRef === selection.destinationRef)
  ) {
    return denied(selection, 'STALE');
  }
  if (!proof.destinationVerified || merchant === (authority === 'CARRIER')) {
    return { _tag: 'UNAVAILABLE' };
  }
  if (
    !configured(selection, configuration) ||
    !proof.methodEnabled ||
    !proof.configuredVariants.includes(selection.variant) ||
    !proof.supportedVariants.includes(selection.variant)
  ) {
    return denied(selection, 'DISABLED');
  }
  const { accountRef, amountMinor, environment, sourceSystem } = selection;
  if (amountMinor === 0 || (!merchant && outsideLimits(amountMinor, proof))) {
    return denied(selection, 'LIMIT');
  }
  if (merchant) {
    return { _tag: 'SUPPORTED', capabilityEvidenceRef, pickupCapabilityRef: selection.pickupCapabilityRef, validUntil };
  }
  return {
    _tag: 'SUPPORTED',
    capabilityEvidenceRef,
    carrier: { accountRef, environment, sourceSystem },
    deliveryOfferRef: selection.offerRef,
    validUntil,
  };
};

export const paymentEvidence = (
  selection: CollectionSelection,
  proof: CollectionProof | undefined,
  now: number,
): Effect.Effect<PaymentEvidence, CollectionUnavailable> => {
  const result = verifyCollection(selection, proof, now);
  return Match.value(result).pipe(
    Match.tag('UNAVAILABLE', () =>
      Effect.fail(
        new CollectionUnavailable({
          port: selection.kind === 'MERCHANT' ? 'PICKUP_CAPABILITY' : 'DELIVERY_CAPABILITY',
        }),
      ),
    ),
    Match.tag('NOT_SUPPORTED', (value) => Effect.succeed(value)),
    Match.tag('SUPPORTED', (value) => {
      const { validUntil: _, ...evidence } = value;
      return Effect.succeed(evidence);
    }),
    Match.exhaustive,
  );
};

export const merchantOptions = (
  target: CollectionTarget,
  proofs: readonly CollectionProof[],
  now: number,
  configuration?: MethodConfiguration,
): MerchantOptions => {
  if (target.kind !== 'MERCHANT') {
    return [];
  }
  const variants: MerchantOptions[number]['variants'][number][] = [];
  for (const proof of proofs) {
    const { selection } = proof;
    const decision = verifyCollection(selection, proof, now, configuration);
    if (selection.kind !== 'MERCHANT' || !sameTarget(target, selection) || !('validUntil' in decision)) {
      continue;
    }
    if (
      variants.some(
        (option) =>
          option.variant === selection.variant || option.pickupCapabilityRef === selection.pickupCapabilityRef,
      )
    ) {
      return [];
    }
    variants.push({
      pickupCapabilityRef: selection.pickupCapabilityRef,
      validUntil: decision.validUntil,
      variant: selection.variant,
    });
  }
  const [first, ...rest] = variants;
  return first === undefined ? [] : [{ method: 'PAY_ON_PICKUP_OR_ON_SITE', variants: [first, ...rest] }];
};

// Payment's narrow request cannot itself establish the current purchase or variant.
export const verifyPaymentRequest = (
  request: PaymentCapabilityRequest,
  selection: CollectionSelection,
  proof: CollectionProof | undefined,
  now: number,
): Effect.Effect<PaymentEvidence, CollectionUnavailable> => {
  const merchant = selection.kind === 'MERCHANT';
  const matchesRef = merchant
    ? 'pickupCapabilityRef' in request && request.pickupCapabilityRef === selection.pickupCapabilityRef
    : 'deliveryOfferRef' in request && request.deliveryOfferRef === selection.offerRef;
  if (
    !matchesRef ||
    request.scope.tenantId !== selection.tenantId ||
    request.scope.legalEntityId !== selection.legalEntityId ||
    request.amount.currency !== selection.currency ||
    request.amount.amountMinor !== selection.amountMinor
  ) {
    return Effect.fail(new CollectionUnavailable({ port: merchant ? 'PICKUP_CAPABILITY' : 'DELIVERY_CAPABILITY' }));
  }
  return paymentEvidence(selection, proof, now);
};
