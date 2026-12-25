import { BigDecimal, Option, Predicate, Schema } from 'effect';
import {
  AdoptionInputSchema,
  ChargeInputSchema,
  ChargePurchaseSchema,
  PricedChargeSchema,
  SelectedOfferSchema,
  TariffSchema,
  ShippingHandoffSchema,
} from '../../shared/domain/charge.ts';
import type { AdoptionInput, AdoptionResult, ChargeInput, ChargeResult, Tariff } from '../../shared/domain/charge.ts';

const samePurchase = Schema.toEquivalence(ChargePurchaseSchema);
const sameTariff = Schema.toEquivalence(TariffSchema);
const samePrice = Schema.toEquivalence(PricedChargeSchema);
const sameOffer = Schema.toEquivalence(SelectedOfferSchema);
type Unavailable = Extract<ChargeResult, { _tag: 'UNAVAILABLE' }>;
const unavailable = (reason: Unavailable['reason']): Unavailable => ({ _tag: 'UNAVAILABLE', reason });

export const chargeWeight = (lines: ChargeInput['occurrences']): string | undefined => {
  const weights = [];
  for (const line of lines) {
    if (line.weight?.unitRef !== line.unitRef) {
      return undefined;
    }
    const quantity = BigDecimal.fromString(line.quantity);
    const kg = BigDecimal.fromString(line.weight.kgPerUnit);
    if (Option.isNone(quantity) || Option.isNone(kg)) {
      return undefined;
    }
    weights.push(BigDecimal.multiply(quantity.value, kg.value));
  }
  const { scale, value } = BigDecimal.normalize(BigDecimal.sumAll(weights));
  const digits = String(value);
  if (scale <= 0) {
    return digits.padEnd(digits.length - scale, '0');
  }
  const padded = digits.padStart(scale + 1, '0');
  return `${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
};

const currentEvidence = (
  input: ChargeInput,
  fact: ChargeInput['service'] | ChargeInput['goods'] | ChargeInput['tax'],
) => fact !== undefined && input.now < fact.validUntil && samePurchase(input.purchase, fact.purchase);

const checkService = (input: ChargeInput): Unavailable | Extract<ChargeResult, { _tag: 'EXCLUDED' }> | undefined => {
  const { service } = input;
  if (!currentEvidence(input, service) || service.methodRef !== input.methodRef || service.country !== input.country) {
    return unavailable('SERVICE_UNVERIFIED');
  }
  if (service.kind === 'WEIGHT') {
    const kg = chargeWeight(input.occurrences);
    if (kg === undefined) {
      return unavailable('WEIGHT_UNKNOWN');
    }
    if (
      service.weightKg === undefined ||
      !Option.contains(BigDecimal.fromString(service.weightKg), BigDecimal.fromStringUnsafe(kg))
    ) {
      return unavailable('BAND_UNVERIFIED');
    }
  }
  if (service.status === 'LIMIT_EXCEEDED') {
    return { _tag: 'EXCLUDED', reason: 'LIMIT_EXCEEDED' };
  }
  if (service.kind === 'WEIGHT' && (service.status === 'UNVERIFIED' || service.bandRef === undefined)) {
    return unavailable('BAND_UNVERIFIED');
  }
  if (service.status !== 'SUPPORTED' || (service.kind === 'FIXED' && service.bandRef !== undefined)) {
    return unavailable('SERVICE_UNVERIFIED');
  }
  return undefined;
};

const selectTariff = (input: ChargeInput): Tariff | Unavailable => {
  const { now, purchase, service } = input;
  const b2b = purchase.channel === 'B2B';
  if (b2b && !input.b2bVerified) {
    return unavailable('B2B_UNVERIFIED');
  }
  const matching = input.tariffs.filter(
    (t) =>
      t.tenantId === purchase.tenantId &&
      t.legalEntityId === purchase.legalEntityId &&
      t.marketId === purchase.marketId &&
      t.methodRef === input.methodRef &&
      t.country === input.country &&
      t.validFrom <= now &&
      now < t.validUntil &&
      (b2b || t.audience === 'COMMON'),
  );
  const band = matching.filter((t) => t.bandRef === service.bandRef);
  const manual = band.filter((t) => t.audience === 'B2B');
  const candidates = manual.length > 0 ? manual : band;
  if (candidates.length > 1) {
    return unavailable('TARIFF_CONFLICT');
  }
  return (
    candidates[0] ??
    unavailable(
      service.kind === 'WEIGHT' && matching.some((t) => t.bandRef !== undefined) ? 'BAND_GAP' : 'TARIFF_MISSING',
    )
  );
};

// A scheduled manual rate takes precedence even if the common tariff has not ended.
const tariffExpiry = (input: ChargeInput, selected: Tariff) => {
  let end = selected.validUntil;
  if (input.purchase.channel === 'B2B' && selected.audience === 'COMMON') {
    for (const t of input.tariffs) {
      if (
        t.audience === 'B2B' &&
        t.tenantId === selected.tenantId &&
        t.legalEntityId === selected.legalEntityId &&
        t.marketId === selected.marketId &&
        t.methodRef === selected.methodRef &&
        t.country === selected.country &&
        t.bandRef === selected.bandRef &&
        t.validFrom > input.now
      ) {
        end = Math.min(end, t.validFrom);
      }
    }
  }
  return end;
};

const checkGoods = ({ goods, purchase }: ChargeInput): Unavailable | undefined => {
  if (goods === undefined) {
    return unavailable('GOODS_UNVERIFIED');
  }
  const b2b = purchase.channel === 'B2B';
  if (b2b && (purchase.counterpartyId === undefined || goods.buyerVatPayer === undefined)) {
    return unavailable('BUYER_STATUS_UNKNOWN');
  }
  const payerBasis = b2b && goods.buyerVatPayer === true ? 'NET' : 'GROSS';
  if (goods.displayBasis !== (goods.sellerVatPayer ? payerBasis : 'FINAL')) {
    return unavailable('BASIS_CONFLICT');
  }
  return undefined;
};

const covers = (input: ChargeInput, ids: readonly string[]) => {
  const unique = new Set(ids);
  return (
    ids.length === input.occurrences.length &&
    unique.size === ids.length &&
    input.occurrences.every((line) => unique.has(line.occurrenceId))
  );
};

const validTax = (input: ChargeInput, tariff: Tariff, displayBasis: string) => {
  const { tax } = input;
  return (
    tax !== undefined &&
    currentEvidence(input, tax) &&
    sameTariff(tax.tariff, tariff) &&
    tax.displayBasis === displayBasis &&
    covers(input, tax.affectedOccurrenceIds) &&
    (tariff.amountMinor === 0) === (tax.displayMinor === 0)
  );
};
export const priceCharge = (input: ChargeInput): ChargeResult => {
  if (
    !Schema.is(ChargeInputSchema)(input) ||
    !covers(
      input,
      input.occurrences.map((line) => line.occurrenceId),
    ) ||
    input.methodRef === input.offerRef
  ) {
    return unavailable('INVALID_INPUT');
  }
  const { goods, methodRef, now, occurrences, offerRef, ownerRevision, purchase, service } = input;
  if (now >= input.validUntil) {
    return unavailable('OFFER_CHANGED');
  }
  const rejected = checkService(input);
  if (rejected !== undefined) {
    return rejected;
  }
  const tariff = selectTariff(input);
  if (!Schema.is(TariffSchema)(tariff)) {
    return tariff;
  }
  if (goods === undefined || !currentEvidence(input, goods)) {
    return unavailable('GOODS_UNVERIFIED');
  }
  const conflict = checkGoods(input);
  if (conflict !== undefined) {
    return conflict;
  }
  const { amountBasis, amountMinor, currency } = tariff;
  const { displayBasis } = goods;
  const convert = displayBasis !== 'FINAL' && amountBasis !== displayBasis;
  const tax = convert ? input.tax : undefined;
  if (convert && !validTax(input, tariff, displayBasis)) {
    return unavailable('TAX_UNVERIFIED');
  }
  const validUntil = Math.min(
    input.validUntil,
    goods.validUntil,
    service.validUntil,
    tariffExpiry(input, tariff),
    tax?.validUntil ?? input.validUntil,
  );
  const result = {
    _tag: 'PRICED',
    amountBasis,
    amountMinor,
    currency,
    displayBasis,
    displayMinor: tax?.displayMinor ?? amountMinor,
    goods,
    occurrences,
    selectedOffer: { evidenceRef: offerRef, methodRef, offerRef, ownerRevision, purchase, validUntil },
    service,
    tariff,
    validUntil,
  } as const;
  return tax === undefined ? result : { ...result, tax };
};

const rationalCzk = (amountMinor: number) => {
  const value = BigInt(amountMinor);
  let a = value;
  let b = 100n;
  while (b !== 0n) {
    [a, b] = [b, a % b];
  }
  return { denominator: String(100n / a), numerator: String(value / a) };
};

const validPromotion = ({ current, merchandiseProofId, promotion, promotionRequired, selected }: AdoptionInput) => {
  if (promotion === undefined) {
    return !promotionRequired;
  }
  return (
    promotion.validUntil > current.now &&
    promotion.merchandiseProofId === merchandiseProofId &&
    sameOffer(promotion.delivery, selected.selectedOffer) &&
    (promotion.outcome === 'APPLIED') === (promotion.application !== undefined)
  );
};

export const adoptCharge = (input: AdoptionInput): AdoptionResult => {
  if (!Schema.is(AdoptionInputSchema)(input)) {
    return unavailable('INVALID_INPUT');
  }
  const { current, promotion, revision, selected, shippingAmountId } = input;
  const price = priceCharge(current);
  if (!Predicate.isTagged(price, 'PRICED')) {
    return price;
  }
  if (!samePrice(price, selected)) {
    return unavailable('OFFER_CHANGED');
  }
  if (!validPromotion(input)) {
    return unavailable('PROMOTION_UNVERIFIED');
  }
  const free = promotion?.outcome === 'APPLIED';
  const { amountBasis, currency, displayBasis } = price;
  const amountMinor = free ? 0 : price.amountMinor;
  const shippingSourceRef = { revision, shippingAmountId };
  const [first, ...rest] = price.occurrences;
  const affectedOccurrenceIds = [first.occurrenceId, ...rest.map((line) => line.occurrenceId)] as const;
  const result = {
    _tag: 'CURRENT',
    amountBasis,
    amountMinor,
    currency,
    displayBasis,
    displayMinor: free ? 0 : price.displayMinor,
    purchase: { shippingSourceRef },
    selected,
    shipping: {
      affectedOccurrenceIds,
      source: {
        _tag: 'CURRENT',
        amount: { amount: rationalCzk(amountMinor), amountBasis, currency },
        shippingSourceRef,
      },
    },
    validUntil: Math.min(price.validUntil, promotion?.validUntil ?? price.validUntil),
  } as const;
  return promotion === undefined ? result : { ...result, promotion };
};

const sameHandoff = Schema.toEquivalence(ShippingHandoffSchema);
export const verifyShippingHandoff = (input: AdoptionInput, handoff: typeof ShippingHandoffSchema.Type) => {
  const result = adoptCharge(input);
  return (
    Predicate.isTagged(result, 'CURRENT') && Schema.is(ShippingHandoffSchema)(handoff) && sameHandoff(result, handoff)
  );
};
