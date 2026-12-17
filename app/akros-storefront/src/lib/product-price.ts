import type { Dictionary } from "@/i18n";
import { describeOfferPrice } from "@/lib/format";
import type { MoneyFormat } from "@/lib/format";
import type { CatalogProductSummary } from "@/ontos/catalog-types";

type CatalogPriceInput = Pick<CatalogProductSummary, "priceIsFrom" | "priceMinor" | "currency"> & {
  priceUnavailableReason?: string;
};

export type CatalogPrice =
  | { kind: "variant"; label: string }
  | { kind: "exact"; label: string }
  | { kind: "unavailable"; label: string; reason: string };

/** Show the owner's lowest variant price; unavailable prices are never formatted. */
export const describeCatalogPrice = (
  product: CatalogPriceInput,
  dictionary: Dictionary,
  money: MoneyFormat,
): CatalogPrice => {
  const price = describeOfferPrice(product, money, dictionary);
  return price.available
    ? { kind: product.priceIsFrom ? "variant" : "exact", label: price.label }
    : { kind: "unavailable", label: dictionary.product.priceUnavailable, reason: price.reason };
};

export const getCatalogPriceLabel = (
  product: CatalogPriceInput,
  dictionary: Dictionary,
  money: MoneyFormat,
): string => describeCatalogPrice(product, dictionary, money).label;
