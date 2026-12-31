import { afterEach, expect, it } from "@rstest/core";
import { cleanup, render, screen } from "@testing-library/react";
import { toClientBrand } from "@/brand";
import { akros } from "@/brand/akros";
import { BrandProvider } from "@/brand/brand-context";
import { sroubshop } from "@/brand/sroubshop";
import type { Brand } from "@/brand/types";
import { SiteFooter } from "@/components/site-footer";
import { MarketProvider } from "@/ontos/market-context";
import { testMarket } from "../support/market-fixture";

const renderFooter = (brand: Brand) =>
  render(
    <MarketProvider market={{ ...testMarket, brand: brand.id }}>
      <BrandProvider brand={toClientBrand(brand, "cs")}>
        <SiteFooter />
      </BrandProvider>
    </MarketProvider>,
  );

const href = (name: string) => screen.getByRole("link", { name }).getAttribute("href");

afterEach(cleanup);

it("shows only confirmed AKROS identifiers and links to contacts and pickup", () => {
  const { container } = renderFooter(akros);
  expect(container.textContent).toContain("IČO: 00536792");
  expect(container.textContent).toContain("DIČ: CZ00536792");
  expect(container.textContent).toContain("AKROS, s.r.o.");
  expect(container.textContent).toContain("Chřibská 207/41, Ďáblice, 182 00 Praha 8");
  expect(container.textContent).toContain("Městský soud v Praze, sp. zn. C 168195");
  expect(container.textContent).not.toMatch(/ALXV|2017\/41/iu);
  expect(href("Kontakty a osobní vyzvednutí")).toBe("/cs/kontakty");
  expect(screen.queryByRole("link", { name: "Náhradní plnění" })).toBeNull();
});

it("links AKROS delivery and payment to their respective headings", () => {
  renderFooter(akros);
  expect(href("Doručení k Vám")).toBe("/cs/doprava-a-platba#shipping-methods-title");
  expect(href("Způsoby platby")).toBe("/cs/doprava-a-platba#payment-methods-title");
});

it("keeps the ŠroubShop footer independent of AKROS registration and navigation", () => {
  const { container } = renderFooter(sroubshop);
  expect(container.textContent).not.toContain("00536792");
  expect(href("Osobní vyzvednutí ve Vaší blízkosti")).toBe("/cs/kontakty");
  expect(href("Náhradní plnění")).toBe("/cs/kontakty");
  expect(href("Doručení k Vám")).toBe("/cs/doprava-a-platba");
  expect(href("Způsoby platby")).toBe("/cs/doprava-a-platba");
});
