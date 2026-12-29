import { Schema } from 'effect';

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

const amount = Schema.Int.check(Schema.isBetween({ maximum: 1_000_000_000, minimum: 0 }));
const limit = Schema.Int.check(Schema.isBetween({ maximum: 1_000_000_000, minimum: 1 }));
const parcelTerms = Schema.Struct({
  codMinor: amount,
  freeFromMinor: amount,
  grossPriceMinor: amount,
  maxLengthCm: limit,
  maxWeightGrams: Schema.optionalKey(limit),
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
}

export interface AkrosShipment {
  readonly discountedGoodsGrossMinor: number;
  readonly lines: readonly {
    readonly lengthCm?: number | undefined;
    readonly quantity: number;
    readonly unitWeightGrams?: number | undefined;
  }[];
  readonly postcode?: string;
}

const positive = Schema.is(Schema.Finite.check(Schema.isGreaterThan(0)));
const money = Schema.is(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));

const measure = (tariff: AkrosTariff, shipment: AkrosShipment) => {
  if (shipment.lines.length === 0) {
    return null;
  }
  let weightGrams = 0;
  let missingWeight = false;
  let missingLength = false;
  for (const line of shipment.lines) {
    if (!positive(line.quantity)) {
      return null;
    }
    if (positive(line.unitWeightGrams)) {
      weightGrams += line.unitWeightGrams * line.quantity;
    } else {
      missingWeight = true;
    }
    if (!positive(line.lengthCm)) {
      missingLength = true;
    } else if (tariff.maxLengthCm !== undefined && line.lengthCm > tariff.maxLengthCm) {
      return null;
    }
  }
  if (tariff.maxWeightGrams !== undefined && weightGrams > tariff.maxWeightGrams) {
    return null;
  }
  return { missingWeight, requiresReview: missingLength || missingWeight, weightGrams };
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
  const { missingWeight, requiresReview, weightGrams } = measurements;
  if (tariff.method === 'TOPTRANS') {
    const postcode = shipment.postcode?.replaceAll(/\s/gu, '');
    const rate =
      !missingWeight && postcode !== undefined && postcode.length > 0 && positive(weightGrams)
        ? tariff.toptransRate?.(postcode, weightGrams)
        : undefined;
    return money(rate) && rate > 0
      ? { codMinor: 0, grossPriceMinor: rate, requiresReview }
      : { codMinor: 0, fromMinor: 24_000, grossPriceMinor: null, requiresReview: true };
  }
  if (tariff.method === 'OSOBNI_ODBER') {
    return { codMinor: null, grossPriceMinor: 0, requiresReview: false };
  }
  const free = money(tariff.freeFromMinor) && shipment.discountedGoodsGrossMinor >= tariff.freeFromMinor;
  if (!money(tariff.grossPriceMinor)) {
    return null;
  }
  const fee = tariff.method !== 'PPL_SMART' && money(tariff.codMinor) ? tariff.codMinor : null;
  return {
    codMinor: free && fee !== null ? 0 : fee,
    grossPriceMinor: free ? 0 : tariff.grossPriceMinor,
    requiresReview,
  };
};
