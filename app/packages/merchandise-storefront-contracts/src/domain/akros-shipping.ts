import { BigDecimal, Option, Schema } from 'effect';

export const AkrosPickupBranchSchema = Schema.Literals(['001', '011', '006']);
export type AkrosPickupBranch = typeof AkrosPickupBranchSchema.Type;
export const AkrosPickupLocationsSchema = Schema.Array(
  Schema.Struct({ code: AkrosPickupBranchSchema, title: Schema.NonEmptyString }),
);
export const akrosPickupBranches = [
  { code: '001', title: 'Praha 8 – Ďáblice' },
  { code: '011', title: 'Ostrava – Vítkovice' },
  { code: '006', title: 'Údlice' },
] as const satisfies typeof AkrosPickupLocationsSchema.Type;

/** TOPTRANS cannot be paid online. A switch may further restrict, never extend, the supported combinations. */
export const AkrosOnlinePaymentSchema = Schema.Struct({
  DPD: Schema.Boolean,
  OSOBNI_ODBER: Schema.Boolean,
  PPL: Schema.Boolean,
});
export type AkrosOnlinePayment = typeof AkrosOnlinePaymentSchema.Type;
export const defaultAkrosOnlinePayment: AkrosOnlinePayment = { DPD: true, OSOBNI_ODBER: true, PPL: true };

/** Indicative gross freight for the Czech AKROS checkout. Not a charge or a deposit. */
export const TOPTRANS_FROM_MINOR = 24_000;

const amount = Schema.Int.check(Schema.isBetween({ maximum: 1_000_000_000, minimum: 0 }));
const limit = Schema.Int.check(Schema.isBetween({ maximum: 1_000_000_000, minimum: 1 }));
const parcelTerms = Schema.Struct({
  codMinor: amount,
  freeFromMinor: amount,
  grossPriceMinor: amount,
  maxLengthCm: limit,
  maxWeightGrams: Schema.optionalKey(limit),
  weightLimitScope: Schema.optionalKey(Schema.Literals(['shipment', 'parcel'])),
});
export const AkrosParcelSettingsSchema = Schema.Struct({ DPD: parcelTerms, PPL: parcelTerms });
export type AkrosParcelSettings = typeof AkrosParcelSettingsSchema.Type;
export const defaultAkrosParcelSettings: AkrosParcelSettings = {
  DPD: { codMinor: 5000, freeFromMinor: 300_000, grossPriceMinor: 15_000, maxLengthCm: 170 },
  PPL: { codMinor: 4000, freeFromMinor: 300_000, grossPriceMinor: 13_000, maxLengthCm: 120 },
};

export const AkrosShippingMethodSchema = Schema.Literals(['PPL', 'DPD', 'PPL_SMART', 'TOPTRANS', 'OSOBNI_ODBER']);
export type AkrosShippingMethod = typeof AkrosShippingMethodSchema.Type;

/** Gross CZK minor units. Supply the selected market's current settings on each calculation. */
export interface AkrosTariff {
  readonly codMinor?: number;
  readonly freeFromMinor?: number;
  readonly grossPriceMinor?: number;
  readonly maxLengthCm?: number;
  readonly maxWeightGrams?: number;
  readonly method: AkrosShippingMethod;
  readonly toptransRate?: (postcode: string, weightGrams: number) => number | undefined;
  /** Existing tariffs limit the whole shipment. Per-parcel checks require a packing allocation. */
  readonly weightLimitScope?: 'shipment' | 'parcel';
}

export interface AkrosShipment {
  readonly discountedGoodsGrossMinor: number;
  readonly lines: readonly {
    readonly lengthCm?: number | undefined;
    /** Supplied by packing, not the cart row ID. Split quantities across entries when packed separately. */
    readonly parcelId?: string;
    readonly quantity: number;
    readonly unitWeightGrams?: number | undefined;
  }[];
  readonly postcode?: string;
}

const positive = Schema.is(Schema.Finite.check(Schema.isGreaterThan(0)));
const money = Schema.is(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));

/** A parent's weight describes a single sales unit, not an arbitrary size or a different pack. */
export const variantParcelWeightGrams = (
  variantGrams: number | undefined,
  variantUnit: string | undefined,
  productGrams: number | undefined,
  productUnit: string | undefined,
) => {
  if (positive(variantGrams)) {
    return variantGrams;
  }
  const unit = productUnit?.trim().toLowerCase();
  const selected = variantUnit?.trim().toLowerCase() ?? unit;
  return unit !== undefined && unit !== '' && unit === selected && positive(productGrams) ? productGrams : undefined;
};

/**
 * Goods sold by the metre leave uncut as one piece: 3 m of a bar are 3 m long, not three pieces. Ropes and chains are
 * coiled, so their metres say nothing about the parcel. AKROS tells them apart only by name ("lanko 4.0", "ŘETĚZY …").
 */
export const isStraightMetreGoods = (unit: string | undefined, names: readonly (string | undefined)[]) =>
  unit?.trim().toLowerCase() === 'm' && !names.some((name) => /(?<!\p{L})(?:lan[aoeu]|lank|řetěz)/iu.test(name ?? ''));

/** The length of an uncut line of such goods; a whole millimetre, so 1.1 m is exactly 1100 mm. */
export const straightMetreLengthMm = (metres: number) => Math.round(metres * 1000);

const validLimit = (value: number | undefined) => value === undefined || positive(value);

const parcelKey = (line: AkrosShipment['lines'][number], byParcel: boolean) =>
  byParcel ? (line.parcelId?.trim() ?? '') : '';

const measure = (tariff: AkrosTariff, shipment: AkrosShipment) => {
  const { maxLengthCm, maxWeightGrams } = tariff;
  if (shipment.lines.length === 0 || !validLimit(maxLengthCm) || !validLimit(maxWeightGrams)) {
    return null;
  }
  const byParcel = maxWeightGrams !== undefined && tariff.weightLimitScope === 'parcel';
  const maxWeight = maxWeightGrams === undefined ? undefined : BigDecimal.fromNumberUnsafe(maxWeightGrams);
  const weights = new Map<string, BigDecimal.BigDecimal>();
  let missingWeight = false;
  let requiresReview = false;
  for (const line of shipment.lines) {
    if (!positive(line.quantity)) {
      return null;
    }
    if (!positive(line.lengthCm)) {
      requiresReview = true;
    } else if (maxLengthCm !== undefined && line.lengthCm > maxLengthCm) {
      return null;
    }
    if (!positive(line.unitWeightGrams)) {
      missingWeight = true;
      continue;
    }
    const group = parcelKey(line, byParcel);
    const lineWeight = BigDecimal.multiply(
      BigDecimal.fromNumberUnsafe(line.unitWeightGrams),
      BigDecimal.fromNumberUnsafe(line.quantity),
    );
    const weight = BigDecimal.sum(weights.get(group) ?? BigDecimal.fromBigInt(0n), lineWeight);
    weights.set(group, weight);
    if (byParcel && group === '') {
      requiresReview = true;
    } else if (maxWeight !== undefined && BigDecimal.isGreaterThan(weight, maxWeight)) {
      return null;
    }
  }
  const weightGrams = BigDecimal.toNumberUnsafe(BigDecimal.sumAll(weights.values()));
  return { missingWeight, requiresReview: requiresReview || missingWeight, weightGrams };
};

const toptransQuote = (
  tariff: AkrosTariff,
  shipment: AkrosShipment,
  { missingWeight, requiresReview, weightGrams }: NonNullable<ReturnType<typeof measure>>,
) => {
  const postcode = shipment.postcode?.trim();
  const rate =
    tariff.toptransRate !== undefined &&
    !missingWeight &&
    postcode !== undefined &&
    /^\d{3} ?\d{2}$/u.test(postcode) &&
    positive(weightGrams)
      ? Option.getOrUndefined(Option.liftThrowable(tariff.toptransRate)(postcode.replace(' ', ''), weightGrams))
      : undefined;
  return money(rate) && rate > 0
    ? { codMinor: 0, grossPriceMinor: rate, requiresReview }
    : { codMinor: 0, fromMinor: TOPTRANS_FROM_MINOR, grossPriceMinor: null, requiresReview: true };
};

/** Reuse the same threshold for a change of payment on an already priced parcel. */
export const akrosParcelCodMinor = (tariff: AkrosTariff, goodsMinor: number) => {
  if ((tariff.method !== 'PPL' && tariff.method !== 'DPD') || !money(tariff.codMinor) || !money(goodsMinor)) {
    return null;
  }
  return money(tariff.freeFromMinor) && goodsMinor >= tariff.freeFromMinor ? 0 : tariff.codMinor;
};

/** Null means unavailable. A null COD fee forbids COD; zero means included. */
export const quoteAkrosShipping = (tariff: AkrosTariff, shipment: AkrosShipment) => {
  if (!money(shipment.discountedGoodsGrossMinor)) {
    return null;
  }
  const measurements = measure(tariff, shipment);
  if (measurements === null) {
    return null;
  }
  const { requiresReview } = measurements;
  if (tariff.method === 'TOPTRANS') {
    return toptransQuote(tariff, shipment, measurements);
  }
  if (tariff.method === 'OSOBNI_ODBER') {
    return { codMinor: null, grossPriceMinor: 0, requiresReview: false };
  }
  const free = money(tariff.freeFromMinor) && shipment.discountedGoodsGrossMinor >= tariff.freeFromMinor;
  if (!money(tariff.grossPriceMinor)) {
    return null;
  }
  return {
    codMinor: akrosParcelCodMinor(tariff, shipment.discountedGoodsGrossMinor),
    grossPriceMinor: free ? 0 : tariff.grossPriceMinor,
    requiresReview: requiresReview || tariff.maxLengthCm === undefined || tariff.maxWeightGrams === undefined,
  };
};
