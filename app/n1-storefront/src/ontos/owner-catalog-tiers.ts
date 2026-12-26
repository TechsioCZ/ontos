import "server-only";
import { StorefrontProductVariantPriceResponseSchema } from "@app/commerce-storefront-api-contracts/products";
import type { StorefrontCatalogPrices } from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import { Effect } from "effect";
import type { StorefrontConfiguration } from "./config";
import { storefrontRoute } from "./edge";
import { StorefrontReadUnavailable } from "./gateway";

/** A tier carries net only. Ask Pricing and Tax for the exact threshold purchase, never infer VAT or round. */
const decimal = (value: string) => {
  const [whole, fraction = ""] = value.split(".");
  return { integer: BigInt(`${whole}${fraction}`), scale: 10n ** BigInt(fraction.length) };
};
export const unitMinor = (total: string, quantity = "1") => {
  const money = decimal(total);
  const count = decimal(quantity);
  const numerator = 100n * money.integer * count.scale;
  const denominator = count.integer * money.scale;
  if (denominator <= 0n || numerator % denominator !== 0n) {
    return null;
  }
  const result = Number(numerator / denominator);
  return Number.isSafeInteger(result) && result > 0 ? result : null;
};
export const readTiers = (
  config: StorefrontConfiguration,
  marketId: string,
  locale: string,
  currency: string,
  quote: StorefrontCatalogPrices["items"][number],
) =>
  Effect.gen(function* tierPrices() {
    const tiers: { minimumQuantity: number; priceMinor: number }[] = [];
    if (quote.outcome !== "PRICED") {
      return tiers;
    }
    const { productId, unitId, variantId } = quote;
    for (const { netAmount, thresholdQuantity: quantity } of quote.tiers.filter(
      (tier) => Number(tier.thresholdQuantity) > 1,
    )) {
      const minimumQuantity = Number(quantity);

      const params = new URLSearchParams({ locale, marketId, quantity, unitId });
      const result = yield* storefrontRoute(
        config,
        { method: "GET", path: `/products/${productId}/variants/${variantId}/price?${params}` },
        StorefrontProductVariantPriceResponseSchema,
      );
      const { price } = result;
      if (
        result.productId !== productId ||
        price.variantId !== variantId ||
        price.unitId !== unitId ||
        price.packageOptionId !== undefined ||
        price.quantity !== quantity
      ) {
        return yield* new StorefrontReadUnavailable({ reason: "contract" });
      }
      if (
        price.outcome !== "PRICED" ||
        price.currencyCode !== currency ||
        price.taxInclusive?.currencyCode !== currency
      ) {
        continue;
      }
      const net = unitMinor(netAmount);
      const priceMinor = unitMinor(price.taxInclusive.amount, quantity);
      if (net !== null && net === unitMinor(price.amount, quantity) && priceMinor !== null) {
        tiers.push({ minimumQuantity, priceMinor });
      }
    }
    return tiers.toSorted((a, b) => a.minimumQuantity - b.minimumQuantity);
  });
