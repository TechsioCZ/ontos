// Storefront brand, chosen per server instance by `STOREFRONT_BRAND` (read at request time, never at build time),
// so one build artifact serves every brand. Server-only: client components get `toClientBrand()` via
// BrandProvider, so no brand profile is bundled for the browser.
import "server-only";
import { akros } from "./akros";
import { sroubshop } from "./sroubshop";
import { BRAND_IDS } from "./types";
import type { Brand, BrandId, BrandLocale, ClientBrand } from "./types";

const brands = { akros, sroubshop } satisfies Readonly<Record<BrandId, Brand>>;

/** The brand of this instance; unset means AKROS, an unknown value fails loudly instead of falling back. */
export const getBrand = (): Brand => {
  const value = process.env.STOREFRONT_BRAND?.trim() ?? "";
  const configured = value === "" ? "akros" : value;
  const brand = BRAND_IDS.find((id) => id === configured);
  if (brand === undefined) {
    throw new Error(
      `STOREFRONT_BRAND=${JSON.stringify(configured)} is not a storefront brand (${BRAND_IDS.join(", ")})`,
    );
  }
  return brands[brand];
};

/** Brand copy language of a market locale (`cs`, `sk`); every other locale reads English. */
export const brandLocale = (locale: string | undefined): BrandLocale =>
  locale === "cs" || locale === "sk" ? locale : "en";

/** The chrome client components need, in the market's language. */
export const toClientBrand = (brand: Brand, locale: string | undefined): ClientBrand => {
  const copy = brand.copy[brandLocale(locale)];
  const contact: ClientBrand["contact"] = { email: brand.contact.email };
  if (brand.contact.phone !== undefined) {
    contact.phone = brand.contact.phone;
  }
  return {
    contact,
    copyright: copy.copyright,
    logo: brand.logo,
    name: brand.name,
    production:
      brand.production && copy.production
        ? {
            externalUrl: brand.production.externalUrl,
            headerLabel: copy.production.headerLabel,
            path: "/kategorie/akroscz-vyroba",
            sidebarLabel: copy.production.sidebarLabel,
          }
        : null,
  };
};

export type { Brand, ClientBrand } from "./types";
