import { PurchasePurposeVoucherOutcomeSchema } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  PricingPromotionSourceBasisSchema,
  PromotionMerchandiseApplicationSetSchema,
} from '@app/pricing-contracts/domain/promotion-application-set';

const tenantId = '11111111-1111-4111-8111-111111111111';
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.promotion',
  resourceId,
  resourceType,
  tenantId,
});
const promotionRef = ref('commerce.promotion.promotion', '22222222-2222-4222-8222-222222222222');
const voucherRef = ref('commerce.promotion.voucher', '33333333-3333-4333-8333-333333333333');
const product = {
  activation: 'VOUCHER',
  allocations: [{ amount: '0.105', eligibleBasis: '1.05', occurrenceId: 'a' }],
  applicationId: '44444444-4444-4444-8444-444444444444',
  appliedBenefit: '0.105',
  configuredBenefit: { kind: 'PERCENTAGE', percentage: '10' },
  currencyCode: 'CZK',
  eligibleBasis: '1.05',
  layer: 'PRODUCT',
  occurrenceId: 'a',
  promotionRef,
  voucherRef,
};
const cart = {
  activation: 'AUTOMATIC',
  allocations: [{ amount: '0.045', eligibleBasis: '0.945', occurrenceId: 'a' }],
  applicationId: '55555555-5555-4555-8555-555555555555',
  appliedBenefit: '0.045',
  configuredBenefit: { amount: '0.045', currencyCode: 'CZK', kind: 'FIXED_MONETARY_AMOUNT' },
  currencyCode: 'CZK',
  eligibleBasis: '0.945',
  layer: 'CART',
  promotionRef,
};
const set = {
  applications: [product, cart],
  basisEvidenceRef: 'basis:1',
  basisMode: 'NET_TAX_EXCLUSIVE',
  basisSource: { kind: 'TENANT_RULE', reference: 'rule:1', revision: '1' },
  cartRanking: { orderedPromotionIds: [promotionRef.resourceId], policyRevision: 1 },
  completeness: 'COMPLETE_MERCHANDISE_MONETARY',
  currencyCode: 'CZK',
  lines: [
    { exactRemainingAmount: '0.9', inputAmount: '1.05', occurrenceId: 'a' },
    { exactRemainingAmount: '-100', inputAmount: '-100', occurrenceId: 'b' },
  ],
  notApplicable: [],
  outcome: 'APPLIED',
  purchaseRef: 'purchase:1',
  shipping: 'UNRESOLVED',
  tenantId,
};
const decodes = (input: Schema.Json): boolean =>
  Option.isSome(Schema.decodeUnknownOption(PromotionMerchandiseApplicationSetSchema)(input));
const reads = (input: Schema.Json): boolean =>
  Option.isSome(Schema.decodeUnknownOption(PricingPromotionSourceBasisSchema)(input));

describe('Promotion application set consumed by Pricing', () => {
  it('keeps every application, its exact sub-cent amounts and an unrelated negative line', () => {
    expect(decodes(set)).toBe(true);
  });

  it('rejects a lost, flattened or double-applied contribution', () => {
    // Dropping the first application leaves the line reduced by more than the set explains.
    expect(decodes({ ...set, applications: [cart] })).toBe(false);
    expect(decodes({ ...set, applications: [product, { ...cart, appliedBenefit: '0.05' }] })).toBe(false);
    expect(decodes({ ...set, applications: [product, { ...cart, eligibleBasis: '0.044' }] })).toBe(false);
    expect(
      decodes({
        ...set,
        applications: [
          product,
          {
            ...cart,
            allocations: [
              { amount: '0.04', eligibleBasis: '0.945', occurrenceId: 'a' },
              { amount: '0.005', eligibleBasis: '0.945', occurrenceId: 'a' },
            ],
          },
        ],
      }),
    ).toBe(false);
    expect(decodes({ ...set, applications: [product, cart, { ...cart, applicationId: voucherRef.resourceId }] })).toBe(
      false,
    );
  });

  it('rejects wrong cardinality, order, recipient or Tenant', () => {
    expect(decodes({ ...set, applications: [cart, product] })).toBe(false);
    expect(decodes({ ...set, applications: [{ ...product, occurrenceId: 'b' }, cart] })).toBe(false);
    expect(decodes({ ...set, tenantId: voucherRef.resourceId })).toBe(false);
    expect(decodes({ ...set, outcome: 'PROVEN_NONE' })).toBe(false);
  });

  it('does not turn a zero benefit into an application or a foreign refusal into this tenant’s evidence', () => {
    const zero = {
      ...cart,
      allocations: [{ amount: '0', eligibleBasis: '0.945', occurrenceId: 'a' }],
      appliedBenefit: '0',
    };
    expect(
      decodes({
        ...set,
        applications: [product, zero],
        lines: [{ exactRemainingAmount: '0.945', inputAmount: '1.05', occurrenceId: 'a' }],
      }),
    ).toBe(false);
    const refusal = { layer: 'CART', promotionRef, reason: 'LOST_ON_PRIORITY', voucherRef };
    expect(decodes({ ...set, notApplicable: [refusal] })).toBe(true);
    expect(
      decodes({
        ...set,
        notApplicable: [{ ...refusal, voucherRef: { ...voucherRef, tenantId: promotionRef.resourceId } }],
      }),
    ).toBe(false);
  });

  it('requires the basis source and a ranking that explains the cart winner', () => {
    const { basisSource, cartRanking, ...unexplained } = set;
    expect(decodes({ ...unexplained, cartRanking })).toBe(false);
    expect(decodes({ ...unexplained, basisSource })).toBe(false);
    expect(decodes({ ...set, cartRanking: { ...cartRanking, orderedPromotionIds: [] } })).toBe(false);
    expect(
      decodes({
        ...set,
        cartRanking: { ...cartRanking, orderedPromotionIds: [promotionRef.resourceId, promotionRef.resourceId] },
      }),
    ).toBe(false);
    // A launch-rule basis carries no rule revision.
    expect(decodes({ ...set, basisSource: { kind: 'B2C_LAUNCH', reference: 'basis:1' } })).toBe(true);
  });

  it('never relabels NET as GROSS and repeats no occurrence', () => {
    const basis = {
      amountBasis: 'NET_TAX_EXCLUSIVE',
      currencyCode: 'CZK',
      lines: [{ amount: '1.05', occurrenceId: 'a' }],
      observedAt: '2026-12-01T10:00:00.000Z',
      pricingCompositionRef: 'composition:1',
      pricingCompositionRevision: '1',
      purchaseRef: 'purchase:1',
      validUntil: '2026-12-01T11:00:00.000Z',
    };
    expect(reads(basis)).toBe(true);
    expect(reads({ ...basis, amountBasis: 'GROSS_TAX_INCLUSIVE' })).toBe(false);
    expect(reads({ ...basis, currencyCode: 'EUR' })).toBe(false);
    expect(reads({ ...basis, lines: [...basis.lines, ...basis.lines] })).toBe(false);
    expect(reads({ ...basis, validUntil: basis.observedAt })).toBe(false);
  });

  it('expresses a GROSS basis only as TAX evidence beside the NET basis, never as a relabelled NET (H4)', () => {
    const gross = {
      amountBasis: 'GROSS',
      currencyCode: 'CZK',
      grossEvidence: {
        candidateDigest: 'a'.repeat(64),
        evidenceRef: `tax:gross-basis:${'b'.repeat(64)}`,
        validUntil: '2026-12-01T10:05:00.000Z',
      },
      lines: [{ amount: '1.27', occurrenceId: 'a' }],
      observedAt: '2026-12-01T10:00:00.000Z',
      pricingCompositionRef: 'composition:1',
      pricingCompositionRevision: '1',
      purchaseRef: 'purchase:1',
      validUntil: '2026-12-01T11:00:00.000Z',
    };
    expect(reads(gross)).toBe(true);
    // without TAX's reference, or with a reference that is not TAX's, there is no GROSS basis
    expect(reads(Object.fromEntries(Object.entries(gross).filter(([key]) => key !== 'grossEvidence')))).toBe(false);
    expect(reads({ ...gross, grossEvidence: { ...gross.grossEvidence, evidenceRef: 'tax:merchandise:x' } })).toBe(
      false,
    );
    expect(reads({ ...gross, grossEvidence: { ...gross.grossEvidence, candidateDigest: 'short' } })).toBe(false);
    // the old GROSS literal of the resolved mode is not a basis literal, and a NET basis stays NET whatever it carries
    expect(reads({ ...gross, amountBasis: 'GROSS_TAX_INCLUSIVE' })).toBe(false);
    expect(
      Option.map(
        Schema.decodeUnknownOption(PricingPromotionSourceBasisSchema)({ ...gross, amountBasis: 'NET_TAX_EXCLUSIVE' }),
        (basis) => basis.amountBasis,
      ),
    ).toStrictEqual(Option.some('NET_TAX_EXCLUSIVE'));
  });
});

const accepts = (value: Schema.Json) =>
  Option.isSome(Schema.decodeUnknownOption(PurchasePurposeVoucherOutcomeSchema, { onExcessProperty: 'error' })(value));

describe('Purchase-purpose Voucher evidence', () => {
  const applied = { outcome: 'APPLIED', slot: 'CART', voucherId: voucherRef.resourceId };
  const discount = { amount: '0.100000000000000001', amountBasis: 'GROSS', currencyCode: 'CZK' };
  it('requires a positive exact monetary benefit only on the applied CART slot', () => {
    expect(accepts({ ...applied, discount })).toBe(true);
    expect(accepts({ ...applied, discount: { ...discount, amountBasis: 'NET_TAX_EXCLUSIVE' } })).toBe(true);
    expect(accepts(applied)).toBe(false);
    for (const amount of ['0', '-1', '1.00', '1e2', '1.0000000000000000001', 'NaN']) {
      expect(accepts({ ...applied, discount: { ...discount, amount } }), amount).toBe(false);
    }
    expect(accepts({ ...applied, discount: { ...discount, currencyCode: 'czk' } })).toBe(false);
    expect(accepts({ ...applied, discount: { ...discount, amountBasis: 'GROSS_TAX_INCLUSIVE' } })).toBe(false);
    expect(accepts({ ...applied, discount, occurrenceId: 'a' })).toBe(false);
    expect(accepts({ ...applied, discount, voucherId: 'raw-code' })).toBe(false);
    for (const other of [
      { ...applied, occurrenceId: 'a', slot: 'PRODUCT' },
      { ...applied, outcome: 'LOST_ON_PRIORITY' },
      { ...applied, outcome: 'ZERO_BENEFIT' },
      { ...applied, outcome: 'NO_POSITIVE_ELIGIBLE_BASIS' },
      { ...applied, outcome: 'SHIPPING_NOT_EVALUATED', slot: 'SHIPPING' },
    ]) {
      expect(accepts(other)).toBe(true);
      expect(accepts({ ...other, discount })).toBe(false);
    }
  });
});
