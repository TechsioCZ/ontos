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

/** The public AKROS shop, whichever host answers: its feeds, and its canonical and sitemap URLs once indexed. */
export const AKROS_ORIGIN = "https://akros.cz";

/** AKROS sells only in Czechia. ŠroubShop serves every market its owners list, with the code in `src/sroubshop`. */
export const hasSeveralMarkets = () => getBrandId() === "sroubshop";
