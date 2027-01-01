import { amount } from "@/feeds/feed-format";
import { getProductStockStatus } from "@/lib/product-stock";
import type { CatalogProduct } from "@/ontos/catalog-types";

type OfferUnit = CatalogProduct | CatalogProduct["detail"]["variants"][number];

const isPriced = ({ priceMinor, priceUnavailableReason }: OfferUnit) =>
  priceMinor > 0 && (priceUnavailableReason ?? "") === "";

/** AKROS sells what is not in stock to order. Stock the page cannot confirm claims nothing. */
const availabilityOf = (units: readonly OfferUnit[]) => {
  const statuses = new Set(units.map(getProductStockStatus));
  if (statuses.has("in-stock")) {
    return "https://schema.org/InStock";
  }
  return statuses.has("unknown") ? undefined : "https://schema.org/BackOrder";
};

interface StructuredOffers {
  "@type": "AggregateOffer" | "Offer";
  availability: string | undefined;
  highPrice?: string;
  lowPrice?: string;
  offerCount?: number;
  price?: string;
  priceCurrency: string;
}

/**
 * schema.org offers of an AKROS retail product at the unit prices with VAT its page shows: one `Offer`, or the price
 * range of its priced variants. None without a shown price. Pass the guest's product, never a customer's prices.
 */
export const productStructuredOffers = (product: CatalogProduct): StructuredOffers | undefined => {
  const { currency, detail } = product;
  const units: readonly OfferUnit[] = detail.variants.length > 0 ? detail.variants : [product];
  const priced = units.filter(isPriced);
  if (priced.length === 0) {
    return undefined;
  }
  const price = (priceMinor: number) => amount({ currency, priceMinor });
  const shared = { availability: availabilityOf(priced), priceCurrency: currency };
  if (units.length === 1) {
    return { "@type": "Offer", ...shared, price: price(priced[0].priceMinor) };
  }
  const prices = priced.map(({ priceMinor }) => priceMinor);
  return {
    "@type": "AggregateOffer",
    ...shared,
    highPrice: price(Math.max(...prices)),
    lowPrice: price(Math.min(...prices)),
    offerCount: priced.length,
  };
};
