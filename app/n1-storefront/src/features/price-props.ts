import type { PriceBlockProps } from "@techsio/ui-kit/molecules/price-block";
import type { Dictionary } from "@/i18n";
import type { ProductCardModel } from "@/ontos/catalog-model";

const isDecimalAmount = (value: string): value is `${number}` => /^-?\d+e-\d+$/u.test(value);

export const formatMarketAmount = (
  amountMinor: number,
  locale: string,
  currency: ProductCardModel["currency"],
  display: "compact" | "fixed" = "compact",
) => {
  const formatter = new Intl.NumberFormat(locale === "en" ? "en-GB" : "cs-CZ", {
    currency,
    minimumFractionDigits: display === "compact" && currency === "CZK" ? 0 : undefined,
    style: "currency",
  });
  const digits = formatter.resolvedOptions().maximumFractionDigits;
  // Intl accepts exact decimal strings; dividing a large safe integer can lose a minor unit.
  const amount = `${amountMinor}e-${digits}`;
  if (!isDecimalAmount(amount)) {
    throw new RangeError("Invalid market amount");
  }
  return formatter.format(amount);
};

/** Display the owner amount in the Figma price slot; variant count is not proof of a price range. */
export const priceProps = (
  product: Pick<ProductCardModel, "currency" | "originalPriceMinor" | "priceFrom" | "priceMinor">,
  d: Pick<Dictionary, "priceExcludingVat" | "priceUnavailable"> &
    Partial<Pick<Dictionary, "originalPrice">>,
  locale: string,
  priceExcludingVatMinor: number | null = null,
): PriceBlockProps => {
  if (product.priceMinor === null) {
    return { label: d.priceUnavailable, state: "on-request" };
  }
  const amountLabel = formatMarketAmount(product.priceMinor, locale, product.currency);
  const original =
    product.originalPriceMinor !== undefined && product.originalPriceMinor > product.priceMinor
      ? {
          originalLabel: formatMarketAmount(product.originalPriceMinor, locale, product.currency),
          originalSrLabel: d.originalPrice ?? "",
          state: "discounted" as const,
        }
      : { state: "known" as const };
  if (priceExcludingVatMinor !== null && !product.priceFrom) {
    return {
      amountLabel,
      ...original,
      taxLabel: d.priceExcludingVat.replace("{amount}", () =>
        formatMarketAmount(priceExcludingVatMinor, locale, product.currency),
      ),
    };
  }
  return { amountLabel, ...original };
};
