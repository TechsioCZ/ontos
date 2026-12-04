import type { RenderOptions } from "@testing-library/react";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { BrandProvider } from "@/brand/brand-context";
import { akros } from "@/brand/akros";
import { toClientBrand } from "@/brand";
import { CatalogProvider } from "@/ontos/catalog-provider";
import type { ClientMarket } from "@/ontos/market-context";
import { MarketProvider } from "@/ontos/market-context";
import { fixtureProducts, fixtureCategories } from "./catalog-fixture";
import { testMarket } from "./market-fixture";

export const fixtureSnapshot = {
  catalog: { homepageFeaturedProductIds: [], products: fixtureProducts },
  categories: { categories: fixtureCategories },
};
const defaultMarket: ClientMarket = { ...testMarket, live: [] };

export const StorefrontProviders = ({
  children,
  market = defaultMarket,
}: {
  children: ReactNode;
  market?: ClientMarket;
}) => (
  <MarketProvider market={market}>
    <BrandProvider brand={toClientBrand(akros, market.locale)}>
      <CatalogProvider snapshot={fixtureSnapshot}>{children}</CatalogProvider>
    </BrandProvider>
  </MarketProvider>
);

export const renderStorefront = (ui: ReactNode, options?: RenderOptions) =>
  render(ui, { wrapper: StorefrontProviders, ...options });
