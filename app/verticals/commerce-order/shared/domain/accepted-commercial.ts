import { purchasePayable } from '@app/commerce-cart-finalization-contracts/domain/purchase-payable';
import { PaymentTermsResolutionResponseSchema } from '@app/commerce-customer-context/api/payment-terms-resolution';
import {
  PricingCommercialTotalBreakdownSchema,
  PricingPublishedCommercialLineSchema,
} from '@app/pricing-contracts/domain/commercial-total';
import { decimalSumEquals } from '@app/pricing-contracts/domain/exact-decimal';
import { guestPurchaseRefOf } from '@app/tax-contracts/domain/guest-purchase-binding';
import type { GuestPurchaseRef } from '@app/tax-contracts/domain/guest-purchase-binding';
import { BigDecimal, DateTime, Effect, Match, Option, Predicate, Schema } from 'effect';
import type { AcceptedPurchase } from './accepted-purchase.ts';
import {
  OrderFinalPurchaseEvidenceSchema,
  OrderTaxCandidateSchema,
  OrderTaxFinalizationEvidenceSchema,
} from './order-finalization-evidence.ts';

const text = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(256));
const revision = Schema.Int.check(Schema.isGreaterThan(0));
const money = Schema.Struct({
  amount: text.check(Schema.isPattern(/^(?:0|[1-9]\d{0,28})(?:\.\d{1,2})?$/u)),
  currency: Schema.Literal('CZK'),
});
const display = { language: text, name: text };
const binding = {
  cartId: text.pipe(Schema.brand('CartId')),
  cartRevision: revision,
  submissionId: text.pipe(Schema.brand('OrderSubmissionRef')),
};
const offer = { offerId: text.pipe(Schema.brand('OfferId')), offerRevision: revision };
export const shippingPriceFields = {
  amountBasis: Schema.Literals(['NET', 'GROSS']),
  displayBasis: Schema.Literals(['NET', 'GROSS', 'FINAL']),
  displayMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
};
const deliverySchema = Schema.Struct({
  ...binding,
  ...display,
  ...offer,
  ...shippingPriceFields,
  collectionRef: Schema.optionalKey(text),
  correlationRef: text,
  destinationRef: text,
  method: text,
  origin: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('TARIFF'), tariffRef: text }),
    Schema.Struct({ kind: Schema.Literal('PROMOTION'), ...offer, deliveryResultRef: text, promotionResultRef: text }),
  ]),
  price: money,
  restrictions: Schema.Array(text),
  service: text,
  shipping: OrderTaxCandidateSchema.fields.shipping.schema,
});
const paymentSchema = Schema.Struct({
  ...binding,
  ...display,
  collectionRef: Schema.optionalKey(text),
  method: Schema.Literals([
    'ONLINE_GATEWAY',
    'BANK_TRANSFER_ADVANCE',
    'CASH_ON_DELIVERY',
    'DEFERRED_INVOICE',
    'PAY_ON_PICKUP_OR_ON_SITE',
  ]),
  methodRef: text,
  methodRevision: revision,
  profileId: text.pipe(Schema.brand('ProfileId')),
  resolution: PaymentTermsResolutionResponseSchema,
});

// Only frozen commercial facts enter the Bundle. Pricing's Confirmation and lineage bind the resulting hash.
export const AcceptedCommercialSchema = Schema.Struct({
  checkoutNetTax: Schema.Array(
    Schema.Struct({
      exactAmount: text.check(Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u)),
      taxableSupplyUnitId: text.pipe(Schema.brand('TaxableSupplyUnitId')),
    }),
  ),
  delivery: Schema.Union([deliverySchema, Schema.Null]),
  foreignEvidenceRef: text,
  includedShippingTax: money,
  payable: money,
  payment: paymentSchema,
  precision: Schema.Literal(2),
  pricing: Schema.Struct({
    ...binding,
    breakdown: PricingCommercialTotalBreakdownSchema,
    lines: Schema.NonEmptyArray(
      Schema.Struct({
        ...PricingPublishedCommercialLineSchema.fields,
        pricingLineRef: text,
        selectionId: text.pipe(Schema.brand('SelectionId')),
        selectionRevision: revision,
      }),
    ),
    pricingNetCommercialTotal: money,
    promotionResultRef: Schema.optionalKey(text),
    subjectRef: text,
    tenantId: text.pipe(Schema.brand('TenantId')),
  }),
  pricingResultId: text.pipe(Schema.brand('PricingResultId')),
  pricingResultRevision: revision,
  purchaseValue: OrderFinalPurchaseEvidenceSchema.fields.purchaseValue,
  tax: Schema.toEncoded(OrderTaxFinalizationEvidenceSchema),
});
export type AcceptedCommercial = typeof AcceptedCommercialSchema.Type;

type FinalTax = Extract<typeof OrderTaxFinalizationEvidenceSchema.Type.result, { _tag: 'FINALIZED' }>;
type Decision = FinalTax['handoff']['outcome']['decision'];
type Line = AcceptedPurchase['lines'][number];

const sameAmount = (value: { denominator: string; numerator: string }, decimal: string) =>
  BigInt(value.numerator) * 10n ** BigInt(decimal.split('.')[1]?.length ?? 0) ===
  BigInt(decimal.replace('.', '')) * BigInt(value.denominator);

const matchesCatalog = (
  line: Line,
  catalog: Decision['purchaseBinding']['purchaseDemandOccurrences'][number]['catalogSelection'] | undefined,
) =>
  catalog?.productRef === line.product.id &&
  catalog.variantRef === line.variant.id &&
  catalog.productConfigurationRef === (line.configuration.length > 0 ? line.selectionId : undefined) &&
  catalog.packageOption?.packageOptionRef === line.packageOption?.option.id &&
  catalog.packageOption?.pinnedContentRevisionRef === line.packageOption?.content.id &&
  catalog.setCompositionRevisionRef?.setCompositionId === line.set?.composition.id &&
  catalog.setCompositionRevisionRef?.revision === line.set?.composition.revision;
const matchesOrigin = (delivery: NonNullable<AcceptedCommercial['delivery']>, c: AcceptedCommercial) => {
  const { origin } = delivery;
  return (
    origin.kind === 'TARIFF' ||
    (origin.offerId === delivery.offerId &&
      origin.offerRevision === delivery.offerRevision &&
      origin.promotionResultRef === c.pricing.promotionResultRef)
  );
};
const matchesBinding = (b: Decision['purchaseBinding'], p: AcceptedPurchase, c: AcceptedCommercial) =>
  String(b.tenantId) === p.tenantId &&
  b.sellingLegalEntityRef === p.legalEntityId &&
  b.currency === p.currency &&
  b.purchaseCandidateRef === p.cartId &&
  b.traceabilityContext.storefrontRef === p.storefrontId &&
  b.traceabilityContext.actingPrincipalRef === (p.buyer.principalId ?? undefined) &&
  b.pricingResultRef.pricingResultId === c.pricingResultId &&
  b.pricingResultRef.revision === c.pricingResultRevision;
const matchesLine = (line: Line, decision: Decision, pricing: AcceptedCommercial['pricing'], rounding: string) => {
  const occurrence = decision.purchaseBinding.purchaseDemandOccurrences.find(
    (o) => o.occurrenceId === line.occurrenceId,
  );
  const published = pricing.lines.find((o) => o.occurrenceId === line.occurrenceId);
  const unit = decision.units.find((u) => u.taxableSupplyUnit.mapping.occurrenceId === line.occurrenceId);
  const basis = unit?.taxableBasisInterpretation.components.find((c) => Predicate.isTagged(c, 'LINE_COMMERCIAL_VALUE'));
  const catalog = occurrence?.catalogSelection;
  return (
    occurrence !== undefined &&
    published !== undefined &&
    basis !== undefined &&
    Predicate.isTagged(basis, 'LINE_COMMERCIAL_VALUE') &&
    matchesCatalog(line, catalog) &&
    occurrence.quantity.unitRef === line.unit &&
    decimalSumEquals(line.quantity, [occurrence.quantity.amount]) &&
    published.selectionId === line.selectionId &&
    published.selectionRevision === line.selectionRevision &&
    published.publicationProfile.profileVersion === rounding &&
    published.publishedLineValue.currencyCode === 'CZK' &&
    published.roundingAdjustment.currencyCode === 'CZK' &&
    basis.amountBasis === 'NET' &&
    basis.pricingLineRef === published.pricingLineRef &&
    sameAmount(basis.amount, published.publishedLineValue.amount)
  );
};

const pricingMatches = (c: AcceptedCommercial, p: AcceptedPurchase, d: Decision) => {
  const { pricing, purchaseValue: v } = c;
  const {
    breakdown,
    lines,
    pricingNetCommercialTotal: { amount },
  } = pricing;
  const parts = Object.values(breakdown);
  return (
    pricing.tenantId === p.tenantId &&
    pricing.subjectRef === (p.buyer.kind === 'GUEST' ? p.buyer.guestEvidenceRef.id : p.buyer.profileId) &&
    v.sourceRef === c.pricingResultId &&
    v.sourceRevision === String(c.pricingResultRevision) &&
    v.monetaryAmount.currency === 'CZK' &&
    decimalSumEquals(amount, [v.monetaryAmount.amount]) &&
    parts.every((part) => part.currencyCode === 'CZK') &&
    decimalSumEquals(
      amount,
      parts.map((part) => part.amount),
    ) &&
    (breakdown.promotionAllocationTotal.amount === '0' || pricing.promotionResultRef !== undefined) &&
    decimalSumEquals(
      breakdown.pricingLineRoundingAdjustmentTotal.amount,
      lines.map((l) => l.roundingAdjustment.amount),
    ) &&
    decimalSumEquals(
      amount,
      lines.map((l) => l.publishedLineValue.amount),
    ) &&
    lines.length === p.lines.length &&
    new Set(lines.map((l) => l.pricingLineRef)).size === lines.length &&
    d.purchaseBinding.purchaseDemandOccurrences.length === p.lines.length &&
    p.lines.every((line) => matchesLine(line, d, pricing, v.roundingRuleRevision))
  );
};

const minor = (value: string) => BigInt(value.replace('.', '')) * 10n ** BigInt(2 - (value.split('.')[1]?.length ?? 0));
// Delivery supplies the TAX-backed conversion. Never derive a mixed-rate price from a single VAT rate.
const matchesDisplay = (delivery: NonNullable<AcceptedCommercial['delivery']>, p: AcceptedPurchase, d: Decision) => {
  const { amountBasis, displayBasis, displayMinor, price } = delivery;
  const source = minor(price.amount);
  const shown = BigInt(displayMinor);
  if (d.sellerVatRegime === 'NON_PAYER') {
    return displayBasis === 'FINAL' && shown === source;
  }
  if (displayBasis === 'FINAL' || (p.buyer.kind !== 'COUNTERPARTY' && displayBasis !== 'GROSS')) {
    return false;
  }
  if (source === 0n || displayBasis === amountBasis) {
    return shown === source;
  }
  return displayBasis === 'GROSS' ? shown >= source : shown > 0n && shown <= source;
};

const methodFor = { PICKUP: 'PICKUP', POSTAL: 'HOME_DELIVERY' } as const;
const matchesShippingAllocation = (
  d: Decision,
  { amountBasis, price, shipping }: NonNullable<AcceptedCommercial['delivery']>,
) => {
  const allocation = d.shippingAllocation;
  return (
    d.sellerVatRegime === 'NON_PAYER' ||
    (allocation !== undefined &&
      allocation.unitAllocations.length === shipping.affectedOccurrenceIds.length &&
      allocation.unitAllocations.every((a) => a.basisComponent.amountBasis === amountBasis) &&
      sameAmount(allocation.ownerIssuedShippingAmount, price.amount))
  );
};
const deliveryMatches = (c: AcceptedCommercial, p: AcceptedPurchase, d: Decision) => {
  const { delivery } = c;
  const ref = d.purchaseBinding.shippingSourceRef;
  if (delivery === null) {
    return ref === undefined && p.deliveryDestination.result === 'DELIVERY_NOT_REQUIRED';
  }
  const {
    amountBasis,
    price,
    shipping: { affectedOccurrenceIds: ids, source },
  } = delivery;
  return (
    p.deliveryDestination.result === 'DELIVERY_DESTINATION_RESOLVED' &&
    delivery.method === methodFor[p.deliveryDestination.destination.kind] &&
    delivery.destinationRef === p.deliveryDestination.evidence.id &&
    matchesOrigin(delivery, c) &&
    matchesDisplay(delivery, p, d) &&
    Predicate.isTagged(source, 'CURRENT') &&
    ref !== undefined &&
    ref.shippingAmountId === source.shippingSourceRef.shippingAmountId &&
    ref.revision === source.shippingSourceRef.revision &&
    source.amount.currency === price.currency &&
    source.amount.amountBasis === amountBasis &&
    sameAmount(source.amount.amount, price.amount) &&
    ids.length === p.lines.length &&
    p.lines.every((line) => ids.some((id) => id === line.occurrenceId)) &&
    matchesShippingAllocation(d, delivery)
  );
};

const paymentMatches = ({ delivery, payment }: AcceptedCommercial, p: AcceptedPurchase, t: string) => {
  const { collectionRef, method, resolution: r } = payment;
  if (!('definition' in r)) {
    return false;
  }
  const {
    definition: {
      lifecycle: { effectiveFrom, effectiveTo },
      paymentTermRef,
      semantics,
    },
  } = r;
  return (
    payment.profileId === p.buyer.profileId &&
    paymentTermRef.tenantId === p.tenantId &&
    (p.buyer.kind !== 'GUEST' ||
      (r.customerPaymentTermsRevision === null && !Predicate.isTagged(r, 'PREFERRED_ENTITLEMENT'))) &&
    r.resolvedAt <= t &&
    // Current at T over the owner's half-open interval: a scheduled end after T keeps the term Current.
    Option.exists(DateTime.make(effectiveFrom), (from) => DateTime.formatIso(from) <= t) &&
    (effectiveTo === null || Option.exists(DateTime.make(effectiveTo), (to) => t < DateTime.formatIso(to))) &&
    semantics.calculationRuleVersion === 2 &&
    // Only a deferred invoice needs NET_DAYS. Paying earlier keeps the confirmed NET_DAYS term unchanged (#2141).
    (method !== 'DEFERRED_INVOICE' || semantics.kind === 'NET_DAYS') &&
    (method === 'CASH_ON_DELIVERY' || method === 'PAY_ON_PICKUP_OR_ON_SITE') === (collectionRef !== undefined) &&
    (method !== 'PAY_ON_PICKUP_OR_ON_SITE' ||
      (p.deliveryDestination.result === 'DELIVERY_DESTINATION_RESOLVED' &&
        p.deliveryDestination.destination.kind === 'PICKUP')) &&
    collectionRef === delivery?.collectionRef
  );
};

/**
 * How a Bundle is read. A `NEW` admission meets the current rules. A `RETAINED` Bundle was admitted earlier and keeps
 * the rules it was admitted under, so a stored Order stays readable and recoverable without recomputing its Tax.
 */
const CommercialAdmissionSchema = Schema.Literals(['NEW', 'RETAINED']);
export type CommercialAdmission = typeof CommercialAdmissionSchema.Type;
/** Facts the pure check cannot derive itself: TAX's reference of a Guest purchase is a WebCrypto digest. */
export interface CommercialTrust {
  readonly admission: CommercialAdmission;
  /** TAX's reference of this Guest's purchase; none for a signed-in buyer. */
  readonly guestPurchaseRef: Option.Option<GuestPurchaseRef>;
}

/**
 * TAX's reference of the Guest purchase (#2392), derived with TAX's own function from the verified Guest session the
 * Bundle already holds (`buyer.guestId`, the session Pricing verified) in the purchase's Tenant and seller.
 */
export const commercialTrustOf = (purchase: AcceptedPurchase, admission: CommercialAdmission) =>
  (purchase.buyer.kind === 'GUEST'
    ? guestPurchaseRefOf({
        guestSessionRef: purchase.buyer.guestId,
        sellingLegalEntityRef: purchase.legalEntityId,
        tenantId: purchase.tenantId,
      }).pipe(Effect.map(Option.some))
    : Effect.succeed(Option.none<GuestPurchaseRef>())
  ).pipe(Effect.map((guestPurchaseRef): CommercialTrust => ({ admission, guestPurchaseRef })));

type Purchaser = Decision['purchaseBinding']['purchasingSubject'];
/**
 * #2394 replaces #2044 for a Guest: TAX binds the Guest's own purchase, never the Party that the later #341
 * attribution names, so the attribution changes neither the Tax identity nor the price. Retail keeps its Retail
 * Customer (#2034) and a company its Counterparty (#2033). Only a Bundle retained from before #2394 may still name
 * the attributed Party as a Retail Customer; a new Guest admission never does.
 */
const purchaserMatches = (subject: Purchaser, buyer: AcceptedPurchase['buyer'], trust: CommercialTrust) =>
  Match.value(buyer).pipe(
    Match.discriminatorsExhaustive('kind')({
      COUNTERPARTY: ({ counterpartyId }) =>
        Predicate.isTagged(subject, 'COUNTERPARTY') && subject.counterpartyRef === counterpartyId,
      GUEST: ({ partyId }) =>
        (Predicate.isTagged(subject, 'GUEST') &&
          Option.exists(trust.guestPurchaseRef, (ref) => ref === subject.guestPurchaseRef)) ||
        (trust.admission === 'RETAINED' &&
          Predicate.isTagged(subject, 'RETAIL_CUSTOMER') &&
          subject.purchasingSubjectRef === partyId),
      // Customer Context verifies the Retail profile for this purchase. Historical orders
      // predating the profile binding retain the original Party-based TAX statement.
      RETAIL: ({ partyId, profileId }) =>
        Predicate.isTagged(subject, 'RETAIL_CUSTOMER') &&
        (subject.purchasingSubjectRef === profileId ||
          (trust.admission === 'RETAINED' && subject.purchasingSubjectRef === partyId)),
    }),
  );

const taxMatches = (tax: FinalTax, c: AcceptedCommercial, p: AcceptedPurchase, t: string, trust: CommercialTrust) => {
  const { evidence, handoff } = tax;
  const { decision, result } = handoff.outcome;
  const b = decision.purchaseBinding;
  const subject = b.purchasingSubject;
  const seller = evidence.sellerVatRegime.selection;
  return (
    tax.finalOrderTaxRef.tenantId === p.tenantId &&
    handoff.submissionRef === p.submissionId &&
    DateTime.formatIso(handoff.orderCommitmentTime) === t &&
    DateTime.formatIso(decision.taxRelevantTime) === t &&
    DateTime.formatIso(evidence.taxRelevantTime) === t &&
    DateTime.toEpochMillis(evidence.taxEvaluationTime) === DateTime.toEpochMillis(decision.taxEvaluationTime) &&
    DateTime.formatIso(evidence.sellerVatRegime.selectedFor) === t &&
    Predicate.isTagged(seller, 'DECLARED') &&
    seller.regime === decision.sellerVatRegime &&
    seller.declarationRevisionRef.revision === decision.declarationRevisionRef.revision &&
    (decision.sellerVatRegime === 'NON_PAYER'
      ? Predicate.isTagged(tax.customerSafe, 'SELLER_NOT_VAT_PAYER') && result.purchaseTaxTotal.amount === '0.00'
      : Predicate.isTagged(tax.customerSafe, 'TAX_AMOUNT') &&
        tax.customerSafe.purchaseTaxTotal.amount === result.purchaseTaxTotal.amount) &&
    matchesBinding(b, p, c) &&
    purchaserMatches(subject, p.buyer, trust)
  );
};

// Verify the source of every exact NET contribution independently of the shared payable calculation.
const grossTaxMatches = (c: AcceptedCommercial, { decision, result }: FinalTax['handoff']['outcome']) => {
  const allocations = decision.shippingAllocation?.unitAllocations;
  if (allocations === undefined || allocations.length !== c.checkoutNetTax.length) {
    return false;
  }
  const evidenceById = new Map(c.checkoutNetTax.map((item) => [item.taxableSupplyUnitId, item]));
  const units = new Map(decision.units.map((unit) => [unit.taxableSupplyUnit.unitId, unit]));
  const totals = new Map(result.units.map((item) => [item.taxableSupplyUnitId, item]));
  for (const { basisComponent, taxableSupplyUnitId: id } of allocations) {
    const evidence = evidenceById.get(id);
    const unit = units.get(id);
    const proof = totals.get(id);
    const total = proof?.exactTaxContribution;
    if (
      evidence === undefined ||
      unit === undefined ||
      total === undefined ||
      !Predicate.isTagged(unit.treatment, 'TAXABLE')
    ) {
      return false;
    }
    const net = BigDecimal.fromStringUnsafe(evidence.exactAmount);
    const rate = BigDecimal.fromStringUnsafe(unit.treatment.ratePercent);
    const shipping = basisComponent.amount;
    // (combined VAT - NET VAT) / allocated GROSS = rate / (100 + rate), without division.
    const residual = BigInt(total.numerator) * 10n ** BigInt(net.scale) - net.value * BigInt(total.denominator);
    const freight = proof?.shippingTax?.exact;
    if (
      freight !== undefined &&
      residual * BigInt(freight.denominator) !==
        BigInt(freight.numerator) * BigInt(total.denominator) * 10n ** BigInt(net.scale)
    ) {
      return false;
    }
    if (
      residual * BigInt(shipping.denominator) * (100n * 10n ** BigInt(rate.scale) + rate.value) !==
      BigInt(shipping.numerator) * rate.value * BigInt(total.denominator) * 10n ** BigInt(net.scale)
    ) {
      return false;
    }
    evidenceById.delete(id);
  }
  return evidenceById.size === 0;
};

const payableMatches = (c: AcceptedCommercial, tax: FinalTax, admission: CommercialAdmission) => {
  const { decision, result } = tax.handoff.outcome;
  const amountBasis = c.delivery?.amountBasis ?? 'NET';
  const payer = decision.sellerVatRegime === 'VAT_PAYER';
  const roundingRevision = result.taxRoundingPolicy.revision;
  if (roundingRevision === 1 && admission === 'NEW' && payer && c.delivery !== null) {
    return false;
  }
  const shippingTaxMinor =
    roundingRevision === 2 && payer
      ? result.units.reduce((sum, item) => sum + minor(item.shippingTax?.published.amount ?? '0'), 0n)
      : undefined;
  if (shippingTaxMinor !== undefined && c.delivery !== null && c.delivery.displayBasis !== amountBasis) {
    const source = minor(c.delivery.price.amount);
    const shown = amountBasis === 'GROSS' ? source - shippingTaxMinor : source + shippingTaxMinor;
    if (shown !== BigInt(c.delivery.displayMinor)) {
      return false;
    }
  }
  if (payer && amountBasis === 'GROSS' && !grossTaxMatches(c, tax.handoff.outcome)) {
    return false;
  }
  return Option.exists(
    purchasePayable({
      amountBasis,
      checkoutNetTax: c.checkoutNetTax,
      goodsNetMinor: minor(c.pricing.pricingNetCommercialTotal.amount),
      lineCount: c.pricing.lines.length,
      purchaseTaxMinor: payer ? minor(result.purchaseTaxTotal.amount) : undefined,
      roundingRevision,
      shippingMinor: minor(c.delivery?.price.amount ?? '0'),
      shippingTaxMinor,
    }),
    ({ includedShippingTaxMinor, payableMinor }) =>
      includedShippingTaxMinor === minor(c.includedShippingTax.amount) && payableMinor === minor(c.payable.amount),
  );
};

export const isAcceptedCommercialValid = (
  commercial: AcceptedCommercial,
  purchase: AcceptedPurchase,
  orderCommitmentTime: string,
  trust: CommercialTrust,
): boolean => {
  if (!Schema.is(AcceptedCommercialSchema)(commercial)) {
    return false;
  }
  const decoded = Schema.decodeUnknownOption(OrderTaxFinalizationEvidenceSchema)(commercial.tax);
  if (Option.isNone(decoded) || !Predicate.isTagged(decoded.value.result, 'FINALIZED')) {
    return false;
  }
  const tax = decoded.value.result;
  const { decision } = tax.handoff.outcome;
  return (
    [commercial.pricing, commercial.payment, commercial.delivery].every(
      (item) =>
        item === null ||
        (item.submissionId === purchase.submissionId &&
          item.cartId === purchase.cartId &&
          item.cartRevision === purchase.cartRevision),
    ) &&
    taxMatches(tax, commercial, purchase, orderCommitmentTime, trust) &&
    pricingMatches(commercial, purchase, decision) &&
    deliveryMatches(commercial, purchase, decision) &&
    paymentMatches(commercial, purchase, orderCommitmentTime) &&
    payableMatches(commercial, tax, trust.admission)
  );
};
