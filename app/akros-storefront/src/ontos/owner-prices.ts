import "server-only";
import {
  STOREFRONT_PRICE_PAGE_MAXIMUM,
  StorefrontCatalogPricesQuestionSchema,
  StorefrontCatalogPricesSchema,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import type {
  StorefrontCatalogPrices,
  StorefrontCatalogPricesQuestion,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import { PricingCurrencyCodeSchema } from "@app/pricing-contracts/domain/currency-support";
import { exactHundredthsOf } from "@app/pricing-contracts/domain/exact-decimal";
import { discountedNetMinor } from "@app/shared-contracts/order-line-amounts";
import { isOperationError } from "@ontos/storefront-runtime";
import { Array as Arr, BigDecimal, Effect, Option, Schema } from "effect";
import type { PriceUnavailableReason, StoreCurrency } from "@/lib/format";
import { portalCookie } from "./account";
import type {
  CatalogCustomerPrice,
  CatalogPriceTier,
  CatalogProductVariant,
} from "./catalog-types";
import { OntosError, storefrontRead } from "./gateway";
import type { OperationOptions } from "./gateway";

export type OwnerPriceVariant = StorefrontCatalogPricesQuestion["items"][number] & {
  readonly discountsExcluded?: boolean;
  /** Includes any whole-package constraint. */
  readonly firstOrderableQuantity: number;
  readonly minimumQuantity: number;
};
export interface OwnerPricesInput {
  /** Only the current request's portal session; never a profile or price-list selector. */
  readonly customer?: { readonly cookie: string; readonly origin: string };
  readonly market: {
    readonly currency: StoreCurrency;
    readonly formatLocale: string;
    readonly marketId: string;
  };
  readonly variants: readonly OwnerPriceVariant[];
}

/** No numeric sentinel: a missing amount cannot participate in a product minimum or become a zero quote. */
export type OwnerPrice = { readonly currency: StoreCurrency } & (
  | (Pick<
      CatalogProductVariant,
      "priceMinor" | "priceTiers" | "originalPriceMinor" | "customerPrice"
    > & {
      readonly priceExcludingVatMinor: number;
      readonly priceUnavailableReason?: never;
      readonly vatRate: number;
    })
  | {
      readonly priceMinor?: never;
      readonly priceTiers: [];
      readonly priceUnavailableReason: PriceUnavailableReason;
    }
);

type Item = StorefrontCatalogPrices["items"][number];
type Priced = Extract<Item, { outcome: "PRICED" }>;
const missing = { reason: "missing-price" as const };
const unavailable = (
  currency: StoreCurrency,
  priceUnavailableReason: PriceUnavailableReason = missing.reason,
): OwnerPrice => ({ currency, priceTiers: [], priceUnavailableReason });

// The shop's DTO counts quantities as numbers. Do not silently move a break to another quantity.
const thresholdOf = (text: string) => {
  const decimal = BigDecimal.fromString(text);
  const value = Number(text);
  return value > 0 &&
    value <= Number.MAX_SAFE_INTEGER &&
    Option.isSome(decimal) &&
    BigDecimal.equals(decimal.value, BigDecimal.fromNumberUnsafe(value))
    ? value
    : undefined;
};

/** Net first. The portal rate applies once to each eligible display unit, never to the already rounded gross. */
const displayTier = (
  minimumQuantity: number,
  net: number,
  bps: number,
  vatRate: number,
): CatalogPriceTier | undefined => {
  const discounted = BigInt(discountedNetMinor(net, bps));
  const gross = discounted + (discounted * BigInt(vatRate) + 50n) / 100n;
  if (discounted <= 0n || gross > BigInt(Number.MAX_SAFE_INTEGER)) {
    return undefined;
  }
  const price = {
    minimumQuantity,
    priceExcludingVatMinor: Number(discounted),
    priceMinor: Number(gross),
  };
  return bps > 0 ? { ...price, beforeDiscountMinor: net } : price;
};

const publicBreaks = (
  item: Priced,
  minimum: number,
  base: number,
  vatRate: number,
  verifiedNet: number,
): CatalogPriceTier[] | undefined => {
  const tiers = new Map<number, CatalogPriceTier>();
  const first = displayTier(minimum, base, 0, vatRate);
  if (first === undefined) {
    return undefined;
  }
  tiers.set(minimum, first);
  let forOne = base;
  let previous = 0;
  for (const { netAmount, thresholdQuantity } of item.tiers) {
    const threshold = thresholdOf(thresholdQuantity);
    const net = exactHundredthsOf(netAmount);
    if (threshold === undefined || threshold <= previous || net === undefined) {
      return undefined;
    }
    previous = threshold;
    if (threshold <= 1) {
      forOne = net;
    }
    // All breaks already reached at the minimum collapse to the highest one.
    const tier = displayTier(Math.max(threshold, minimum), net, 0, vatRate);
    if (tier === undefined) {
      return undefined;
    }
    tiers.set(tier.minimumQuantity, tier);
  }
  return forOne === verifiedNet ? [...tiers.values()] : undefined;
};

const wholeVatRate = (rate = "0") =>
  /^\d+(?:\.0+)?$/u.test(rate) && Number.isSafeInteger(Number(rate)) ? Number(rate) : undefined;

const verifyDisplay = (item: Item, variant: OwnerPriceVariant, currency: StoreCurrency) => {
  if (item.outcome !== "PRICED" || item.display.outcome !== "PRICED") {
    return missing;
  }
  const { display } = item;
  const tax = display.taxInclusive;
  // Tax omits the rate only for a confirmed non-payer. Missing Tax itself is not a zero rate.
  if (
    tax === undefined ||
    display.currencyCode !== currency ||
    tax.currencyCode !== currency ||
    display.unitId !== variant.unitId ||
    display.variantId !== variant.variantId ||
    display.packageOptionId !== undefined ||
    display.quantity !== "1"
  ) {
    return missing;
  }
  const vatRate = wholeVatRate(tax.vatRatePercent);
  const net = exactHundredthsOf(display.amount);
  const base = exactHundredthsOf(item.baseNetAmount);
  const gross = exactHundredthsOf(tax.amount);
  if (vatRate === undefined || net === undefined || gross === undefined || base === undefined) {
    return missing;
  }
  if (net === 0 || gross === 0 || base === 0) {
    return { reason: "zero-price" as const };
  }
  if (displayTier(1, net, 0, vatRate)?.priceMinor !== gross) {
    return missing;
  }
  return { base, gross, item, net, tax, vatRate };
};

const personalPrice = (
  { firstOrderableQuantity, minimumQuantity, variantId }: OwnerPriceVariant,
  currency: StoreCurrency,
  bps: number,
  vatRate: number,
  shown: CatalogPriceTier,
  tiers: CatalogPriceTier[],
  group: Priced["group"],
): OwnerPrice => {
  const groupNet = group === undefined ? undefined : exactHundredthsOf(group.netAmount);
  if (group !== undefined && (groupNet === undefined || groupNet === 0)) {
    return unavailable(currency, groupNet === 0 ? "zero-price" : missing.reason);
  }
  const source =
    groupNet === undefined ? tiers : [{ minimumQuantity, priceExcludingVatMinor: groupNet }];
  const priceTiers: CatalogPriceTier[] = [];
  for (const tier of source) {
    const priced = displayTier(tier.minimumQuantity, tier.priceExcludingVatMinor, bps, vatRate);
    if (priced === undefined) {
      return unavailable(currency);
    }
    priceTiers.push(groupNet === undefined ? priced : { ...priced, beforeDiscountMinor: groupNet });
  }
  const personal = priceTiers.findLast((tier) => tier.minimumQuantity <= firstOrderableQuantity);
  if (personal === undefined) {
    return unavailable(currency);
  }
  const customerPrice: CatalogCustomerPrice = {
    basePriceExcludingVatMinor: shown.priceExcludingVatMinor,
    basePriceMinor: shown.priceMinor,
    catalogVariantId: variantId,
    netMinor: personal.priceExcludingVatMinor,
  };
  if (bps > 0) {
    customerPrice.dealerDiscountBps = bps;
  }
  if (group !== undefined && groupNet !== undefined) {
    customerPrice.groupNetMinor = groupNet;
    customerPrice.priceGroupId = group.priceGroupId;
  }
  return {
    currency,
    customerPrice,
    priceExcludingVatMinor: personal.priceExcludingVatMinor,
    priceMinor: personal.priceMinor,
    priceTiers,
    vatRate,
  };
};

const project = (
  answer: Item,
  variant: OwnerPriceVariant,
  currency: StoreCurrency,
  discount: number,
): OwnerPrice => {
  const verified = verifyDisplay(answer, variant, currency);
  if ("reason" in verified) {
    return unavailable(currency, verified.reason);
  }
  const { base, gross, item, net, tax, vatRate } = verified;
  const { group } = item;
  const { firstOrderableQuantity, minimumQuantity } = variant;
  const tiers = publicBreaks(item, minimumQuantity, base, vatRate, net);
  const shown = tiers?.findLast((tier) => tier.minimumQuantity <= firstOrderableQuantity);
  if (tiers === undefined || shown === undefined) {
    return unavailable(currency);
  }
  const bps = variant.discountsExcluded === false ? discount : 0;
  if (group === undefined && bps === 0) {
    const reference =
      tax.reduction === undefined ? undefined : exactHundredthsOf(tax.reduction.referenceAmount);
    const price = {
      currency,
      priceExcludingVatMinor: shown.priceExcludingVatMinor,
      priceMinor: shown.priceMinor,
      priceTiers: tiers,
      vatRate,
    };
    return reference !== undefined && reference > gross && shown.priceMinor === gross
      ? { ...price, originalPriceMinor: reference }
      : price;
  }
  return personalPrice(variant, currency, bps, vatRate, shown, tiers, group);
};

const malformed = () =>
  new OntosError("Invalid Storefront price page", 502, "catalog_prices_malformed");

const uniqueSelections = Effect.fnUntraced(function* selections(
  variants: readonly OwnerPriceVariant[],
) {
  const unique = new Map<string, OwnerPriceVariant>();
  for (const variant of variants) {
    const prior = unique.get(variant.variantId);
    if (
      !Number.isFinite(variant.minimumQuantity) ||
      variant.minimumQuantity <= 0 ||
      !Number.isFinite(variant.firstOrderableQuantity) ||
      variant.firstOrderableQuantity < variant.minimumQuantity ||
      (prior !== undefined &&
        (prior.productId !== variant.productId ||
          prior.unitId !== variant.unitId ||
          prior.minimumQuantity !== variant.minimumQuantity ||
          prior.firstOrderableQuantity !== variant.firstOrderableQuantity ||
          prior.discountsExcluded !== variant.discountsExcluded))
    ) {
      return yield* Effect.fail(
        new OntosError("Invalid Catalog price selection", 400, "invalid_price_selection"),
      );
    }
    unique.set(variant.variantId, variant);
  }
  return unique;
});

const hasHundredths = (currency: StoreCurrency) =>
  new Intl.NumberFormat("en", { currency, style: "currency" }).resolvedOptions()
    .maximumFractionDigits === 2;

/** One Storefront question per bounded page. A customer response is never shared with another request. */
export const readOwnerPrices = Effect.fn("akros.readOwnerPrices")(function* readOwnerPrices(
  { customer, market, variants }: OwnerPricesInput,
  options: OperationOptions = {},
) {
  const found = new Map<string, OwnerPrice>();
  const { currency, formatLocale: locale, marketId } = market;
  const shopper =
    customer === undefined
      ? undefined
      : { cookie: portalCookie(customer.cookie), origin: customer.origin };
  if (
    shopper?.cookie === "" ||
    !Schema.is(PricingCurrencyCodeSchema)(currency) ||
    !hasHundredths(currency)
  ) {
    return yield* Effect.fail(malformed());
  }
  const unique = yield* uniqueSelections(variants);
  const pages = yield* Effect.forEach(
    Arr.chunksOf([...unique.values()], STOREFRONT_PRICE_PAGE_MAXIMUM),
    Effect.fnUntraced(function* readPage(page) {
      const question = yield* Schema.decodeUnknownEffect(StorefrontCatalogPricesQuestionSchema)({
        customer: customer !== undefined,
        items: page.map(({ productId, unitId, variantId }) => ({ productId, unitId, variantId })),
        locale,
        marketId,
      });
      const raw = yield* Effect.tryPromise({
        catch: (cause) => (OntosError.is(cause) || isOperationError(cause) ? cause : malformed()),
        try: async (signal) =>
          await storefrontRead("/catalog-reads/prices", question, {
            ...options,
            shopper,
            signal:
              options.signal === undefined ? signal : AbortSignal.any([options.signal, signal]),
          }),
      });
      const answer = yield* Schema.decodeUnknownEffect(StorefrontCatalogPricesSchema)(raw, {
        onExcessProperty: "error",
      });
      if (
        answer.marketId !== marketId ||
        answer.currencyCode !== currency ||
        answer.items.length !== page.length ||
        (customer === undefined) !== (answer.dealerDiscountBps === undefined)
      ) {
        return yield* Effect.fail(malformed());
      }
      return { answer, page };
    }),
    { concurrency: 3 },
  );
  const rate = pages[0]?.answer.dealerDiscountBps;
  for (const { answer, page } of pages) {
    if (answer.dealerDiscountBps !== rate) {
      return yield* Effect.fail(malformed());
    }
    for (const [index, item] of answer.items.entries()) {
      const variant = page[index];
      if (
        variant === undefined ||
        item.productId !== variant.productId ||
        item.variantId !== variant.variantId ||
        item.unitId !== variant.unitId ||
        (customer === undefined && item.outcome === "PRICED" && item.group !== undefined)
      ) {
        return yield* Effect.fail(malformed());
      }
      found.set(item.variantId, project(item, variant, currency, rate ?? 0));
    }
  }
  return found;
});
