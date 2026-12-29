import type { ClientMarket } from "@/ontos/market-context";
import type { Dictionary } from "@/i18n";
import { describeOfferPrice, formatPrice } from "@/lib/format";
import type { MoneyFormat } from "@/lib/format";
import type { CatalogProduct, CatalogProductSummary } from "@/ontos/catalog-types";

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

/** Both amounts come from the same offer or line. Never reverse VAT on a rounded unit gross. */
export const displayedAmounts = (
  gross: number,
  net: number | undefined,
  channel: Pick<ClientMarket, "brand" | "business"> | undefined,
  cs: Dictionary,
  money: MoneyFormat,
) => {
  const grossPrice = formatPrice(gross, money);
  if (net === undefined) {
    return {
      primary: channel?.brand === "akros" ? `${grossPrice} ${cs.product.includingVat}` : grossPrice,
      secondary: null,
    };
  }
  const netPrice = `${formatPrice(net, money)} ${cs.product.excludingVat}`;
  if (channel?.brand !== "akros") {
    return { primary: grossPrice, secondary: netPrice };
  }
  const withTax = `${grossPrice} ${cs.product.includingVat}`;
  return channel.business === true
    ? { primary: netPrice, secondary: withTax }
    : { primary: withTax, secondary: netPrice };
};

/** A group card is priced by the owner's summary, not by an arbitrary preview variant. */
export const catalogNetMinor = (product: CatalogProduct) =>
  product.variantSummary.minNetPriceMinor ??
  product.detail.priceTiers.find((tier) => tier.priceMinor === product.priceMinor)
    ?.priceExcludingVatMinor;
