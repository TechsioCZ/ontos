import { PRICING_CZK_PUBLICATION_PROFILE } from '@app/pricing-contracts/domain/exact-decimal';
import { GUEST_PURCHASE_REF_PREFIX, GuestPurchaseRefSchema } from '@app/tax-contracts/domain/guest-purchase-binding';
import type { TaxPurchaser } from '@app/tax-contracts/domain/tax-kernel/purchase-binding';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Option, Predicate, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import { AcceptedCommercialSchema } from '../../shared/domain/accepted-commercial.ts';
import type {
  AcceptedCommercial,
  CommercialAdmission,
  CommercialTrust,
} from '../../shared/domain/accepted-commercial.ts';
import type { AcceptedPurchase } from '../../shared/domain/accepted-purchase.ts';

/**
 * A synchronous copy of TAX's `guestPurchaseRefOf` for fixtures. `accepted-commercial.test.ts` proves it gives the
 * same reference as TAX's own function, so a change of TAX's derivation fails that test instead of hiding here.
 */
export const fixtureGuestPurchaseRef = ({ buyer, legalEntityId, tenantId }: AcceptedPurchase) =>
  buyer.kind === 'GUEST'
    ? GuestPurchaseRefSchema.make(
        `${GUEST_PURCHASE_REF_PREFIX}${Hex.encode(
          sha256(utf8ToBytes(JSON.stringify(['tax:guest-purchase:v1', tenantId, legalEntityId, buyer.guestId]))),
        )}`,
      )
    : undefined;
/** TAX's purchaser of the fixture purchase: a Guest by its own purchase, never by the attributed Party (#2394). */
const purchaserOf = (p: AcceptedPurchase) => {
  const { buyer } = p;
  if (buyer.kind === 'COUNTERPARTY') {
    return { _tag: 'COUNTERPARTY', counterpartyRef: buyer.counterpartyId } as const;
  }
  if (buyer.kind === 'GUEST') {
    return { _tag: 'GUEST', guestPurchaseRef: fixtureGuestPurchaseRef(p) } as const;
  }
  return { _tag: 'RETAIL_CUSTOMER', purchasingSubjectRef: buyer.profileId } as const;
};
/** The same commercial terms whose final TAX names another purchaser; the change is still decoded by the contract. */
export const withTaxPurchaser = (
  commercial: AcceptedCommercial,
  purchasingSubject: TaxPurchaser,
): AcceptedCommercial => {
  const { result } = commercial.tax;
  if (!Predicate.isTagged(result, 'FINALIZED') || !Predicate.isTagged(result.handoff.outcome, 'TAX_DETERMINED')) {
    throw new Error('The fixture holds a final TAX decision');
  }
  const { outcome } = result.handoff;
  const purchaseBinding = { ...outcome.decision.purchaseBinding, purchasingSubject };
  const handoff = { ...result.handoff, outcome: { ...outcome, decision: { ...outcome.decision, purchaseBinding } } };
  return Schema.decodeUnknownSync(Schema.toType(AcceptedCommercialSchema))({
    ...commercial,
    tax: { result: { ...result, handoff } },
  });
};
export const fixtureTrust = (purchase: AcceptedPurchase, admission: CommercialAdmission = 'NEW'): CommercialTrust => ({
  admission,
  guestPurchaseRef: Option.fromUndefinedOr(fixtureGuestPurchaseRef(purchase)),
});

const defaultTime = '2026-12-20T10:00:00.000Z';
const money = (amount: string) => ({ amount, currency: 'CZK' });
const priced = (amount: string) => ({ amount, currencyCode: 'CZK' });
const rational = (numerator: string, denominator = '1') => ({ denominator, numerator });
const shippingSourceRef = { revision: 1, shippingAmountId: 'shipping-1' };

const taxRoundingPolicy = { currency: 'CZK', mode: 'ROUND_HALF_UP', precision: '0.01', revision: 2 };
const declarationRevisionRef = { revision: 1 };
const foreignEvidenceOrigin = 'CALLER_SUPPLIED_UNVERIFIED';

const rounding = (
  published: string,
  exactTaxContribution: ReturnType<typeof rational>,
  taxRoundingAdjustment: ReturnType<typeof rational>,
) => ({ exactTaxContribution, publishedTaxAmount: money(published), taxRoundingAdjustment, taxRoundingPolicy });
const scenarios = {
  card: {
    basis: 'GROSS',
    included: '17.18',
    line: '1000',
    net: '1000',
    payable: '1309',
    shipping: '99',
    units: [rounding('227.18', rational('2499', '11'), rational('-1', '550'))],
    vat: '227.18',
  },
  // Two equal lines share the independently rounded 17.18 shipping VAT. Goods retain their per-unit VAT.
  centDown: {
    basis: 'GROSS',
    equalRateLine: rational('5001', '50'),
    included: '17.18',
    line: '100.02',
    net: '200.04',
    payable: '341.04',
    shipping: '99',
    units: [0, 1].map(() => rounding('29.59', rational('1627731', '55000'), rational('-281', '55000'))),
    vat: '59.18',
  },
  centUp: {
    basis: 'GROSS',
    equalRateLine: rational('10003', '100'),
    included: '17.18',
    line: '100.03',
    net: '200.06',
    payable: '341.08',
    shipping: '99',
    units: [0, 1].map(() => rounding('29.60', rational('3255693', '110000'), rational('307', '110000'))),
    vat: '59.20',
  },
  cuts: {
    basis: 'NET',
    included: '0',
    line: '100',
    net: '200',
    payable: '242',
    shipping: '0',
    units: [
      rounding('21.00', rational('21'), rational('0')),
      rounding('0.00', rational('0'), rational('0')),
      rounding('21.00', rational('21'), rational('0')),
    ],
    vat: '42.00',
  },
  free: {
    basis: 'GROSS',
    included: '0',
    line: '1000',
    net: '1000',
    payable: '1210',
    shipping: '0',
    units: [rounding('210.00', rational('210'), rational('0'))],
    vat: '210.00',
  },
  GROSS: {
    basis: 'GROSS',
    included: '14.02',
    line: '100',
    net: '200',
    payable: '332',
    shipping: '99',
    units: [
      rounding('29.92', rational('6972', '233'), rational('-16', '5825')),
      rounding('17.10', rational('3984', '233'), rational('3', '2330')),
    ],
    vat: '47.02',
  },
  NET: {
    basis: 'NET',
    included: '0',
    line: '100',
    net: '200',
    payable: '348.51',
    shipping: '99',
    units: [
      rounding('31.80', rational('740859', '23300'), rational('81', '23300')),
      rounding('17.71', rational('103164', '5825'), rational('-13', '23300')),
    ],
    vat: '49.51',
  },
  nonpayer: {
    basis: 'GROSS',
    included: '0',
    line: '1000',
    net: '1000',
    payable: '1099',
    shipping: '99',
    units: [rounding('0.00', rational('0'), rational('0'))],
    vat: '0.00',
  },
  promotion: {
    basis: 'GROSS',
    included: '0',
    line: '60',
    net: '60',
    payable: '72.60',
    shipping: '0',
    units: [rounding('12.60', rational('63', '5'), rational('0'))],
    vat: '12.60',
  },
};
type Scenario = (typeof scenarios)[keyof typeof scenarios];
const resultId = (scenario: Scenario) =>
  scenario === scenarios.promotion ? 'quotation:order-finalization' : 'pricing-result-1';

const lineAmount = (scenario: Scenario, index: number) =>
  scenario === scenarios.cuts && index === 1 ? '0' : scenario.line;
const shippingProof = (scenario: Scenario, index: number) => {
  if (scenario === scenarios.card) {
    return { exact: rational('189', '11'), published: money('17.18') };
  }
  if ('equalRateLine' in scenario) {
    return { exact: rational('189', '22'), published: money('8.59') };
  }
  if (scenario === scenarios.GROSS) {
    return index === 0
      ? { exact: rational('2079', '233'), published: money('8.92') }
      : { exact: rational('1188', '233'), published: money('5.10') };
  }
  if (scenario === scenarios.NET) {
    return index === 0
      ? { exact: rational('251559', '23300'), published: money('10.80') }
      : { exact: rational('33264', '5825'), published: money('5.71') };
  }
  return { exact: rational('0'), published: money('0.00') };
};

const finalTax = (p: AcceptedPurchase, scenario: Scenario, t: string) => {
  const { buyer, tenantId } = p;
  const pricingResultId = resultId(scenario);
  const noDelivery = p.deliveryDestination.result === 'DELIVERY_NOT_REQUIRED';
  const equalRateLine = 'equalRateLine' in scenario ? scenario.equalRateLine : undefined;
  const purchaseTaxTotal = money(scenario.vat);
  const rows = p.lines.map((line, index) => {
    const { occurrenceId } = line;
    const { packageOption, set } = line;
    const catalogSelection = {
      ...(line.configuration.length > 0 && { productConfigurationRef: line.selectionId }),
      productRef: line.product.id,
      variantRef: line.variant.id,
      ...(packageOption && {
        packageOption: {
          packageOptionRef: packageOption.option.id,
          pinnedContentRevisionRef: packageOption.content.id,
        },
      }),
      ...(set && {
        setCompositionRevisionRef: { revision: set.composition.revision, setCompositionId: set.composition.id },
      }),
    };
    const taxableSupplyUnitId = `unit-${index}`;
    const pricingLineRef = `price-${occurrenceId}`;
    const ratePercent = noDelivery || equalRateLine !== undefined || index === 0 ? '21' : '12';
    const mixedRateShare = index === 0 ? '11979' : '11088';
    const basisComponent = {
      _tag: 'SHIPPING_ALLOCATION',
      amountBasis: scenario.basis,
      shippingSourceRef,
      ...(p.lines.length === 1
        ? { amount: rational(scenario.shipping) }
        : {
            allocationKey: { key: 'GROSS_LINE_VALUE', revision: 1 },
            amount: equalRateLine === undefined ? rational(mixedRateShare, '233') : rational('99', '2'),
          }),
    };
    return {
      allocation: { basisComponent, taxableSupplyUnitId },
      occurrence: { catalogSelection, occurrenceId, quantity: { amount: line.quantity, unitRef: line.unit } },
      result: {
        ...scenario.units[index],
        ...(!noDelivery && scenario !== scenarios.nonpayer && { shippingTax: shippingProof(scenario, index) }),
        taxableSupplyUnitId,
      },
      unit: {
        applicability: 'APPLICABLE',
        governingTaxRuleRevisionRef: { revision: 1, taxRuleId: `cz-${ratePercent}` },
        jurisdiction: {
          jurisdiction: 'CZ_DOMESTIC',
          placeEvidenceRefs: {
            deliveryDestination: p.deliveryDestination.evidence.id,
            sellingLegalEntity: p.legalEntityId,
          },
        },
        taxableBasisInterpretation: {
          components: [
            {
              _tag: 'LINE_COMMERCIAL_VALUE',
              amount: equalRateLine ?? rational(lineAmount(scenario, index)),
              amountBasis: 'NET',
              occurrenceId,
              pricingLineRef,
            },
            ...(noDelivery ? [] : [basisComponent]),
          ],
        },
        taxableSupplyUnit: {
          mapping: {
            _tag: set === undefined ? 'ORDINARY_OCCURRENCE' : 'WHOLE_TREATMENT_SET',
            catalogSelection,
            occurrenceId,
          },
          unitId: taxableSupplyUnitId,
        },
        taxClassification: {
          catalogSelection,
          classificationCode: 'cz-standard-goods',
          completenessEvidenceRef: 'complete-1',
          materialCatalogEvidence: [
            {
              _tag: 'CURRENT',
              catalogFactRef: 'category',
              catalogFactRevisionRef: 'r1',
              factKind: 'TAX_CATEGORY',
              factValue: 'cz-standard-goods',
              ownerEvidenceRef: 'evidence-1',
            },
          ],
        },
        treatment: { _tag: 'TAXABLE', ratePercent },
      },
    };
  });
  const nonpayer = scenario === scenarios.nonpayer;
  const sellerVatRegime = nonpayer ? 'NON_PAYER' : 'VAT_PAYER';
  const decision = {
    decisionId: 'decision-1',
    declarationRevisionRef,
    purchaseBinding: {
      currency: 'CZK',
      pricingResultRef: { pricingResultId, revision: 1 },
      purchaseCandidateRef: p.cartId,
      purchaseDemandOccurrences: rows.map((row) => row.occurrence),
      purchasingSubject: purchaserOf(p),
      sellingLegalEntityRef: p.legalEntityId,
      ...(!noDelivery && { shippingSourceRef }),
      tenantId,
      traceabilityContext:
        buyer.principalId === null
          ? { storefrontRef: p.storefrontId }
          : { actingPrincipalRef: buyer.principalId, storefrontRef: p.storefrontId },
    },
    sellerVatRegime,
    ...(nonpayer
      ? {
          units: rows.map(({ unit }) => ({
            applicability: unit.applicability,
            governingReference: {
              declarationRevisionRef,
              legalBasis: { reference: 'ZDPH § 50 odst. 1 (461/2024 Sb., účinnost 1. 1. 2025)', revision: 1 },
            },
            jurisdiction: unit.jurisdiction,
            taxableBasisInterpretation: { components: unit.taxableBasisInterpretation.components.slice(0, 1) },
            taxableSupplyUnit: unit.taxableSupplyUnit,
            treatment: { _tag: 'SELLER_NOT_VAT_PAYER' },
          })),
        }
      : {
          ...(!noDelivery && {
            shippingAllocation: {
              ownerIssuedShippingAmount: rational(scenario.shipping),
              unitAllocations: rows.map((row) => row.allocation),
            },
          }),
          units: rows.map((row) => row.unit),
        }),
    taxEvaluationTime: t,
    taxRelevantTime: t,
  };
  const result = {
    currency: 'CZK',
    purchaseTaxTotal,
    taxDecisionId: decision.decisionId,
    taxRoundingPolicy,
    units: rows.map((row) => row.result),
  };
  return {
    result: {
      _tag: 'FINALIZED',
      created: true,
      customerSafe: nonpayer
        ? { _tag: 'SELLER_NOT_VAT_PAYER', contractVersion: 2 }
        : { _tag: 'TAX_AMOUNT', contractVersion: 2, purchaseTaxTotal },
      evidence: {
        attempts: 1,
        discarded: [],
        foreignEvidenceOrigin,
        ruleSets: [],
        sellerVatRegime: {
          headRevision: 1,
          selectedFor: t,
          selection: {
            _tag: 'DECLARED',
            declarationRevisionRef,
            effectiveFrom: t,
            effectiveFromOrigin: 'DECLARED',
            provenance: 'MERCHANT_DECLARED',
            regime: sellerVatRegime,
          },
          setFingerprint: 'f'.repeat(64),
        },
        taxEvaluationTime: t,
        taxRelevantTime: t,
      },
      finalOrderTaxRef: {
        moduleId: 'commerce.tax',
        resourceId: 'tax-final',
        resourceType: 'commerce.tax.order-tax-finalization',
        tenantId,
      },
      handoff: {
        foreignEvidenceOrigin,
        orderCommitmentTime: t,
        outcome: { _tag: 'TAX_DETERMINED', decision, result },
        submissionRef: p.submissionId,
      },
    },
  };
};

export const commercialScenario = (
  purchase: AcceptedPurchase,
  key: keyof typeof scenarios,
  t = defaultTime,
): AcceptedCommercial => {
  const { buyer, cartId, cartRevision, submissionId, tenantId } = purchase;
  const binding = { cartId, cartRevision, submissionId };
  const scenario = scenarios[key];
  const pricingResultId = resultId(scenario);
  const definition = {
    code: 'PREPAID',
    compatibilityId: 'prepaid',
    definitionRevisionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    lifecycle: { effectiveFrom: t, effectiveTo: null, state: 'ACTIVE' },
    metadataRevision: 1,
    name: 'Prepaid',
    paymentTermRef: {
      moduleId: 'payment.term-catalog',
      resourceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      resourceType: 'payment.term-catalog.payment-term',
      tenantId,
    },
    semanticFingerprint: 'e'.repeat(64),
    semanticRevisionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    semantics: { calculationRuleVersion: 2, calendarRule: 'NOT_APPLICABLE', kind: 'IMMEDIATE' },
  };
  return Schema.decodeUnknownSync(AcceptedCommercialSchema)({
    checkoutNetTax: {
      card: ['210'],
      centDown: ['21.0042', '21.0042'],
      centUp: ['21.0063', '21.0063'],
      cuts: [],
      free: ['210'],
      GROSS: ['21', '12'],
      NET: [],
      nonpayer: [],
      promotion: ['12.6'],
    }[key].map((exactAmount, index) => ({ exactAmount, taxableSupplyUnitId: `unit-${index}` })),
    delivery:
      purchase.deliveryDestination.result === 'DELIVERY_NOT_REQUIRED'
        ? null
        : {
            ...binding,
            amountBasis: scenario.basis,
            correlationRef: 'delivery-1',
            destinationRef: purchase.deliveryDestination.evidence.id,
            displayBasis: key === 'nonpayer' ? 'FINAL' : 'GROSS',
            displayMinor: key === 'NET' ? 11_551 : Number(scenario.shipping) * 100,
            language: 'cs',
            method: 'HOME_DELIVERY',
            name: 'Kurýr',
            offerId: 'offer-1',
            offerRevision: 1,
            origin: { kind: 'TARIFF', tariffRef: 'tariff-1' },
            price: money(scenario.shipping),
            restrictions: [],
            service: 'STANDARD',

            shipping: {
              affectedOccurrenceIds: purchase.lines.map((l) => l.occurrenceId),
              source: {
                _tag: 'CURRENT',
                amount: { amount: rational(scenario.shipping), amountBasis: scenario.basis, currency: 'CZK' },
                shippingSourceRef,
              },
            },
          },
    foreignEvidenceRef: 'gate-sources-1',
    includedShippingTax: money(scenario.included),
    payable: money(scenario.payable),
    payment: {
      ...binding,
      language: 'cs',
      method: 'ONLINE_GATEWAY',
      methodRef: 'card',
      methodRevision: 1,
      name: 'Kartou',
      profileId: buyer.profileId,

      resolution: {
        _tag: 'EXPLICIT_CHOICE',
        customerPaymentTermsRevision: null,
        definition,
        policyRevision: 'policy-1',
        policySource: 'commerce.customer-context.payment-terms-policy.v1',
        purchasingContextRevision: '1',
        resolvedAt: t,
      },
    },
    precision: 2,
    pricing: {
      ...binding,
      breakdown: {
        baseLineTotal: priced(scenario.net),
        commercialFeeTotal: priced('0'),
        pricingLineRoundingAdjustmentTotal: priced('0'),
        pricingOwnedDiscountTotal: priced('0'),
        promotionAllocationTotal: priced('0'),
        zeroFloorAdjustmentTotal: priced('0'),
      },
      lines: purchase.lines.map(({ occurrenceId, selectionId, selectionRevision }, index) => ({
        occurrenceId,
        pricingLineRef: `price-${occurrenceId}`,
        publicationProfile: PRICING_CZK_PUBLICATION_PROFILE,
        publishedLineValue: priced(lineAmount(scenario, index)),
        roundingAdjustment: priced('0'),
        selectionId,
        selectionRevision,
      })),
      pricingNetCommercialTotal: money(scenario.net),
      subjectRef: buyer.kind === 'GUEST' ? buyer.guestEvidenceRef.id : buyer.profileId,

      tenantId,
    },
    pricingResultId,
    pricingResultRevision: 1,
    purchaseValue: {
      monetaryAmount: money(scenario.net),
      roundingRuleRevision: PRICING_CZK_PUBLICATION_PROFILE.profileVersion,
      sourceRef: pricingResultId,
      sourceRevision: '1',
    },
    tax: finalTax(purchase, scenario, t),
  });
};

export const acceptedCommercial = (purchase: AcceptedPurchase): AcceptedCommercial =>
  commercialScenario(purchase, 'card');
