import { PricingCurrentBackedConfirmationSourceSchema } from '@app/pricing-contracts/domain/commitment-confirmation';
import type { PricingCurrentBackedConfirmationSource } from '@app/pricing-contracts/domain/commitment-confirmation';
import type { PricingCommercialTotalReady } from '@app/pricing-contracts/domain/commercial-total';
import type { PricingEvaluationAttempt, PricingMaterialBinding } from '@app/pricing-contracts/domain/material-change';
import type { PricingMaterialEvidenceReady } from '@app/pricing-contracts/domain/material-evidence';
import type { Option } from 'effect';
import { Schema } from 'effect';

type BindingKind = PricingMaterialBinding['kind'];
type SourceEvidence = PricingMaterialBinding['sourceEvidence'];

/**
 * Every owner-issued #786 result the attempt's final-fenced material evidence retained, each named by its material
 * meaning. The set is exactly the one the Current-backed source contract requires; nothing is read again or inferred.
 */
export const pricingMaterialBindingsOf = (materialEvidence: PricingMaterialEvidenceReady): PricingMaterialBinding[] => {
  const { currencySupport, externalOwnerEvidence, lines, wholePurchase } = materialEvidence.sourceEvidence;
  const meanings: { readonly kind: BindingKind; readonly meaning: string; readonly sourceEvidence: SourceEvidence }[] =
    [
      ...externalOwnerEvidence.catalogSelections.map(({ occurrenceId, sourceEvidence }) => ({
        kind: 'CATALOG_SELECTION' as const,
        meaning: `catalog-selection:${occurrenceId}`,
        sourceEvidence,
      })),
      { kind: 'COMMERCIAL_SCOPE', meaning: 'market', sourceEvidence: externalOwnerEvidence.market },
      ...(externalOwnerEvidence.priceGroupAssignment === undefined
        ? []
        : [
            {
              kind: 'AUDIENCE_OR_GROUP' as const,
              meaning: 'price-group-assignment',
              sourceEvidence: externalOwnerEvidence.priceGroupAssignment,
            },
          ]),
      ...(externalOwnerEvidence.promotion.kind === 'PROMOTION_SELECTED'
        ? [
            {
              kind: 'PROMOTION_OR_ALLOCATION' as const,
              meaning: 'promotion',
              sourceEvidence: externalOwnerEvidence.promotion.sourceEvidence,
            },
          ]
        : []),
      { kind: 'CURRENCY_SUPPORT', meaning: 'currency-support', sourceEvidence: currencySupport },
      ...lines.flatMap(({ commercialFees, lineDiscounts, occurrenceId, pricePath, quantityTiers, zeroFloor }) => [
        { kind: 'EXACT_PRICE_SET' as const, meaning: `price:${occurrenceId}`, sourceEvidence: pricePath.usedPrice },
        ...(pricePath.assignedGroupAbsence === undefined
          ? []
          : [
              {
                kind: 'EXACT_PRICE_SET' as const,
                meaning: `assigned-group-absence:${occurrenceId}`,
                sourceEvidence: pricePath.assignedGroupAbsence,
              },
            ]),
        {
          kind: 'QUANTITY_TIER_SET' as const,
          meaning: `quantity-tiers:${occurrenceId}`,
          sourceEvidence: quantityTiers,
        },
        ...(lineDiscounts.kind === 'DISCOUNT_SELECTED'
          ? [
              {
                kind: 'DISCOUNT_SET' as const,
                meaning: `line-discounts:${occurrenceId}`,
                sourceEvidence: lineDiscounts.sourceEvidence,
              },
            ]
          : []),
        {
          kind: 'COMMERCIAL_FEE_SET' as const,
          meaning: `commercial-fees:${occurrenceId}`,
          sourceEvidence: commercialFees,
        },
        ...(zeroFloor === undefined
          ? []
          : [
              {
                kind: 'ZERO_FLOOR_SCOPE_OR_COVERAGE' as const,
                meaning: `zero-floor:${occurrenceId}`,
                sourceEvidence: zeroFloor,
              },
            ]),
      ]),
      ...(wholePurchase.contractualDiscounts.kind === 'DISCOUNT_SELECTED'
        ? [
            {
              kind: 'WHOLE_PURCHASE_BASIS_OR_ALLOCATION' as const,
              meaning: 'contractual-discounts',
              sourceEvidence: wholePurchase.contractualDiscounts.sourceEvidence,
            },
          ]
        : []),
    ];
  // Position keeps each reference unique and bounded; the meaning only explains it.
  return meanings.map(({ kind, meaning, sourceEvidence }, position) => ({
    bindingRef: `pricing-current-binding:${position}`,
    kind,
    meaningRef: `pricing-current-meaning:${position}:${meaning}`.slice(0, 1000),
    sourceEvidence,
  }));
};

const decodeSource = Schema.decodeUnknownOption(PricingCurrentBackedConfirmationSourceSchema, {
  onExcessProperty: 'error',
});

/**
 * The accepted whole attempt records its snapshot before calculation, binding only what it read first. Its completed
 * snapshot binds every owner result of that same attempt's final-fenced material evidence. Identity, timing and the
 * calculation contract stay the attempt's own: a mismatch with the evidence is refused, never repaired.
 */
export const completePricingCurrentBackedSource = (input: {
  readonly acceptedAttempt: PricingEvaluationAttempt;
  readonly commercialTotal: PricingCommercialTotalReady;
  readonly materialEvidence: PricingMaterialEvidenceReady;
}): Option.Option<PricingCurrentBackedConfirmationSource> => {
  const { acceptedAttempt, commercialTotal, materialEvidence } = input;
  return decodeSource({
    currentness: {
      _tag: 'FRESH',
      attempt: {
        ...acceptedAttempt,
        snapshot: { ...acceptedAttempt.snapshot, materialBindings: pricingMaterialBindingsOf(materialEvidence) },
      },
      retryDirective: 'NONE',
    },
    currentResult: { commercialTotal, kind: 'CURRENT_PRICING_RESULT' },
    kind: 'CURRENT_BACKED',
    materialEvidence,
  });
};
