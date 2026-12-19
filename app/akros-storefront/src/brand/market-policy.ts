import "server-only";
import { BRAND_IDS } from "./types";
import type { BrandId } from "./types";

/** The brand of this instance; unset means AKROS, an unknown value fails loudly instead of falling back. */
export const getBrandId = (): BrandId => {
  const value = process.env.STOREFRONT_BRAND?.trim() ?? "";
  const configured = value === "" ? "akros" : value;
  const brand = BRAND_IDS.find((id) => id === configured);
  if (brand === undefined) {
    throw new Error(
      `STOREFRONT_BRAND="${configured}" is not a storefront brand (${BRAND_IDS.join(", ")})`,
    );
  }
  return brand;
};

// ŠroubShop follows its owner directory; AKROS sells only in Czech.
const locales = {
  akros: ["cs"],
  sroubshop: null,
} satisfies Record<BrandId, readonly string[] | null>;

export const supportsMarket = (locale: string) => locales[getBrandId()]?.includes(locale) ?? true;
