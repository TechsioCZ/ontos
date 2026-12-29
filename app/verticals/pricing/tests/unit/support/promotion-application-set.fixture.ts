/**
 * A schema-valid Promotion owner answer for the stated Pricing basis. It substitutes the owner call
 * only: Pricing's basis, binding checks and composition run unchanged.
 */
import type { PricingDecision } from '@app/pricing-contracts/pricing-decision';
import { subtractPricingExactDecimals } from '@app/pricing-contracts/domain/exact-decimal';
import type { PromotionSetApplication } from '@app/pricing-contracts/domain/promotion-application-set';
import { VerifiedPromotionApplicationSetSchema } from '@app/pricing-contracts/domain/promotion-application-set';
import type { PricingPromotionReplay } from '@app/pricing-contracts/domain/promotion-composition';
import { DateTime, Effect, Schema } from 'effect';

import type { PricingPromotionOwnerPort } from '../../../src/services/promotion-application.service.ts';

export const PROMOTION_PROOF_ID = '00000000-0000-4000-8000-000000000900';
export const PROMOTION_OWNER_REVISION = 'promotion-tenant-generation:7';
export const PROMOTION_PREDICATE_REF = 'commerce.promotion:predicate:fixture';

export interface PromotionApplicationFixture {
  /** Benefit allocated to each original occurrence, as non-negative exact decimals. */
  readonly allocations: readonly {
    readonly amount: string;
    readonly eligibleBasis?: string;
    readonly occurrenceId: string;
  }[];
  readonly applicationId: string;
  readonly appliedBenefit: string;
  readonly configuredBenefit?: PromotionSetApplication['configuredBenefit'];
  readonly eligibleBasis?: string;
  readonly layer: 'CART' | 'PRODUCT';
  readonly promotionId: string;
  readonly voucherId?: string;
}

export interface PromotionOwnerFixtureInput {
  readonly applications: readonly PromotionApplicationFixture[];
  readonly basisMode?: 'GROSS_TAX_INCLUSIVE' | 'NET_TAX_EXCLUSIVE';
  /** Offers the owner decided did not win, as it states them (`LOST_ON_PRIORITY` of a ranked-below cart offer). */
  readonly lostOnPriority?: readonly string[];
  readonly ownerRevision?: string;
  readonly proofId?: string;
}

const PROMOTION_MODULE_ID = 'commerce.promotion' as const;

const promotionRef = (resourceType: 'promotion' | 'voucher', resourceId: string, tenantId: string) => ({
  moduleId: PROMOTION_MODULE_ID,
  resourceId,
  resourceType: `commerce.promotion.${resourceType}` as const,
  tenantId,
});

export const verifiedPromotionSet = Effect.fn('test.verifiedPromotionSet')(function* verifiedPromotionSet(
  input: PromotionOwnerFixtureInput,
  {
    pricingBasis,
  }: {
    readonly pricingBasis: Pick<
      PricingPromotionReplay['pricingBasis'],
      'lines' | 'pricingCompositionRef' | 'purchaseRef'
    >;
  },
  decision: Pick<PricingDecision, 'tenantId'>,
) {
  const { tenantId } = decision;
  const lines = yield* Effect.forEach(
    pricingBasis.lines,
    Effect.fnUntraced(function* line({ amount, occurrenceId }) {
      const reductions = input.applications.flatMap((application) =>
        application.allocations.flatMap((allocation) =>
          allocation.occurrenceId === occurrenceId ? [allocation.amount] : [],
        ),
      );
      const exactRemainingAmount = yield* Effect.reduce(
        reductions,
        () => amount,
        (total: string, reduction) => subtractPricingExactDecimals(total, reduction),
      );
      return { exactRemainingAmount, inputAmount: amount, occurrenceId };
    }),
    { concurrency: 1 },
  );
  const verifiedAt = yield* DateTime.now;
  const ownerRevision = input.ownerRevision ?? PROMOTION_OWNER_REVISION;
  const currentThrough = verifiedAt.pipe(DateTime.add({ seconds: 60 }), DateTime.formatIso);
  return yield* Schema.decodeUnknownEffect(VerifiedPromotionApplicationSetSchema)({
    applicationSet: {
      applications: input.applications.map((application) => {
        const common = {
          allocations: application.allocations.map(({ amount, eligibleBasis, occurrenceId }) => ({
            amount,
            eligibleBasis:
              eligibleBasis ?? pricingBasis.lines.find((line) => line.occurrenceId === occurrenceId)?.amount ?? amount,
            occurrenceId,
          })),
          applicationId: application.applicationId,
          appliedBenefit: application.appliedBenefit,
          configuredBenefit: application.configuredBenefit ?? {
            amount: application.appliedBenefit,
            currencyCode: 'CZK',
            kind: 'FIXED_MONETARY_AMOUNT',
          },
          currencyCode: 'CZK',
          eligibleBasis: application.eligibleBasis ?? application.appliedBenefit,
          layer: application.layer,
          promotionRef: promotionRef('promotion', application.promotionId, tenantId),
        };
        if (application.layer === 'CART') {
          return application.voucherId === undefined
            ? { ...common, activation: 'AUTOMATIC' }
            : {
                ...common,
                activation: 'VOUCHER',
                voucherRef: promotionRef('voucher', application.voucherId, tenantId),
              };
        }
        return {
          ...common,
          activation: 'VOUCHER',
          occurrenceId: application.allocations[0]?.occurrenceId,
          voucherRef: promotionRef('voucher', application.voucherId ?? application.applicationId, tenantId),
        };
      }),
      basisEvidenceRef: pricingBasis.pricingCompositionRef,
      basisMode: input.basisMode ?? 'NET_TAX_EXCLUSIVE',
      basisSource: { kind: 'B2C_LAUNCH', reference: 'fixture:basis-rule' },
      cartRanking: {
        orderedPromotionIds: input.applications.flatMap((application) =>
          application.layer === 'CART' ? [application.promotionId] : [],
        ),
        policyRevision: 1,
      },
      completeness: 'COMPLETE_MERCHANDISE_MONETARY',
      currencyCode: 'CZK',
      lines,
      notApplicable: (input.lostOnPriority ?? []).map((promotionId) => ({
        layer: 'CART',
        promotionRef: promotionRef('promotion', promotionId, tenantId),
        reason: 'LOST_ON_PRIORITY',
      })),
      outcome: input.applications.length === 0 ? 'PROVEN_NONE' : 'APPLIED',
      purchaseRef: pricingBasis.purchaseRef,
      shipping: 'UNRESOLVED',
      tenantId,
    },
    claim: 'CURRENT',
    completenessEvidence: {
      nextApplicabilityBoundary: currentThrough,
      observedAt: DateTime.formatIso(verifiedAt),
      ownerRevision,
      scope: {
        declaredScopeRef: 'commerce.promotion:tenant-scope',
        kind: 'SAFELY_BROADER_SCOPE',
        predicateRef: PROMOTION_PREDICATE_REF,
      },
    },
    currentThrough,
    issuedAt: DateTime.formatIso(verifiedAt),
    ownerModuleId: PROMOTION_MODULE_ID,
    ownerRevision,
    proofId: input.proofId ?? PROMOTION_PROOF_ID,
    verifiedAt: DateTime.formatIso(verifiedAt),
  });
});

/** One exact Cart application on a single line, or an explicitly empty answer. */
export const cartSetFixture = (
  tenantId: string,
  occurrenceId: string,
  winner: 'AUTOMATIC' | 'NONE' | { readonly voucherId: string },
) => {
  const application = {
    allocations: [{ amount: '2', occurrenceId }],
    applicationId: '00000000-0000-4000-8000-000000000912',
    appliedBenefit: '2',
    eligibleBasis: '21.99',
    layer: 'CART',
    promotionId: '00000000-0000-4000-8000-000000000922',
  } as const;
  const applications = winner === 'NONE' ? [] : [winner === 'AUTOMATIC' ? application : { ...application, ...winner }];
  return verifiedPromotionSet(
    { applications },
    {
      pricingBasis: {
        lines: [{ amount: '21.99', occurrenceId }],
        pricingCompositionRef: 'composition:cart',
        purchaseRef: 'purchase:cart',
      },
    },
    { tenantId },
  ).pipe(Effect.map(({ applicationSet }) => applicationSet));
};

export const promotionOwnerFixture = (input: PromotionOwnerFixtureInput): PricingPromotionOwnerPort => ({
  ask: ({ pricingBasis }, decision) =>
    pricingBasis === undefined
      ? Effect.die('This owner substitute answers only a stated basis')
      : verifiedPromotionSet(input, { pricingBasis }, decision).pipe(Effect.orDie),
});

/** The owner's answer when no offer reaches the purchase, Current from the test clock. */
export const noApplicableOffer = (tenantId: string) =>
  DateTime.now.pipe(
    Effect.map((verifiedAt) => ({
      claim: 'NO_APPLICABLE_OFFER' as const,
      currentThrough: DateTime.add(verifiedAt, { seconds: 60 }),
      ownerModuleId: PROMOTION_MODULE_ID,
      ownerRevision: PROMOTION_OWNER_REVISION,
      tenantId,
      verifiedAt,
    })),
  );
