// Storefront brand, chosen per server instance by `STOREFRONT_BRAND` (read at request time, never at build time),
// so one build artifact serves every brand. Server-only: client components get `toClientBrand()` via
// BrandProvider, so no brand profile is bundled for the browser.
import "server-only";
import { akros } from "./akros";
import { sroubshop } from "./sroubshop";
import { getBrandId } from "./market-policy";
import type { Brand, BrandId, BrandLocale, ClientBrand } from "./types";

const brands = { akros, sroubshop } satisfies Readonly<Record<BrandId, Brand>>;

export const getBrand = (): Brand => brands[getBrandId()];

/** Brand copy language of a market locale (`cs`, `sk`); every other locale reads English (ŠroubShop only). */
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
    id: brand.id,
    logo: brand.logo,
    name: brand.name,
    pickupLocations: brand.pickupLocations ?? [],
    production:
      brand.production && copy.production
        ? {
            externalUrl: brand.production.externalUrl,
            headerLabel: copy.production.headerLabel,
            path: "/kategorie/akroscz-vyroba",
            sidebarLabel: copy.production.sidebarLabel,
          }
        : null,
    registration: brand.registration && { ...brand.registration, legalName: brand.legalName },
  };
};

export type { Brand, ClientBrand } from "./types";
