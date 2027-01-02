import { headers } from "next/headers";
import { portalCookie } from "@/ontos/account";
import { StaffSession } from "@/components/staff-session";
import { requestChannel } from "@/ontos/channel";
import { isCompanyInfoPage } from "@/ontos/public-company-pages";
import { getShellSnapshot } from "@/ontos/catalog-server";
import { CatalogProvider } from "@/ontos/catalog-provider";
import localFont from "next/font/local";
import { getRequestTheme } from "@/theme-preview/request";
import { ThemePreviewSelector } from "@/theme-preview/selector";
import { Suspense } from "react";
import type { ReactNode } from "react";

import "./globals.css";

import { getBrand, toClientBrand } from "@/brand";
import { BrandProvider } from "@/brand/brand-context";
import { hasSeveralMarkets } from "@/brand/market-policy";

import { SessionCartProvider } from "@/features/cart/cart-provider";
import { CartNotifications } from "@/features/cart/cart-notifications";
import { NavigationProgress } from "@/components/navigation-progress";
import { dictionaryLanguage } from "@/i18n";
import { selectMarketEntry } from "@/ontos/market";
import { renderOperation } from "@/ontos/render-operation";
import {
  marketReadsFor,
  getMarketResolution,
  getStoreLocale,
  getStorePath,
  toClientMarket,
} from "@/ontos/active-market";
import { MarketProvider } from "@/ontos/market-context";
import { SroubshopMarketGate, SroubshopMarketProvider } from "@/sroubshop/browser";

// Inter is split into two pre-built files (see app/scripts/fonts/subset-fonts.mjs): a preloaded core
// with ASCII, Latin-1, Latin Extended-A and the punctuation Czech copy needs, plus a lazily fetched
// extended file behind unicode-range. Together they keep the complete non-CJK coverage of the
// upstream InterVariable-latin.woff2, so every character the shop can render keeps the same outlines,
// widths and metrics. The core also carries the combining marks and every kerned character, because a
// pair split across the two files would lose its kerning; the extended face lives in
// fonts/inter-extended.generated.css.
//
// next/font/local only accepts literal option values, so the core range is written out below;
// `node app/scripts/fonts/subset-fonts.mjs` rewrites it when the subset changes.
const inter = localFont({
  declarations: [
    {
      prop: "unicode-range",
      value:
        "U+0020-007E, U+00A0-00AC, U+00AE-0148, U+014A-017F, U+0192, U+0218-021B, U+02D2-02D3, U+0300-0304, U+0306-0308, U+030A, U+030C, U+0327, U+2010, U+2013-2014, U+2018-2023, U+2026, U+2034, U+2039-203A, U+203D, U+2043-2044, U+204A-204D, U+204F, U+2071, U+2074, U+2077, U+2079-207B, U+207E-208E, U+2090-2093, U+2095-209C, U+20A1, U+20A7-20A8, U+20AB-20AC, U+20AF, U+20B2, U+20B4-20B5, U+20B8, U+20BD, U+20BF, U+2116-2117, U+211E-211F, U+2122, U+2126, U+2132, U+2160-216B, U+216F, U+2190, U+2192, U+2212, U+221E, U+2248, U+2260, U+2264-2265",
    },
  ],
  display: "swap",
  src: "../fonts/InterVariable-core.woff2",
  style: "normal",
  variable: "--font-sf",
  weight: "400 900",
});

export { generateMetadata } from "./storefront-metadata";

export const dynamic = "force-dynamic";
const RootLayout = async ({ children }: Readonly<{ children: ReactNode }>) => {
  const path = await getStorePath();
  if (path.startsWith("/pozvanka/")) {
    return (
      <html className={`${inter.variable} light bg-base`} lang="cs">
        <body>
          <StaffSession />
          {children}
        </body>
      </html>
    );
  }
  const [requestHeaders, channel] = await Promise.all([headers(), requestChannel()]);
  const companyPage = isCompanyInfoPage(path) && channel === "B2B";
  // Navigation needs only the live directory entry. Start it alongside the offer reads.
  const navigation = async () => {
    if (companyPage) {
      return null;
    }
    const selected = selectMarketEntry(
      await getStoreLocale(),
      await marketReadsFor(renderOperation()).directory(),
    );
    return selected.kind === "live" ? await getShellSnapshot() : null;
  };
  const [previewTheme, resolution, snapshot] = await Promise.all([
    getRequestTheme(),
    getMarketResolution(),
    navigation(),
  ]);
  const themeSelector =
    previewTheme === undefined ? null : (
      <Suspense fallback={null}>
        <ThemePreviewSelector theme={previewTheme} />
      </Suspense>
    );

  const brand = getBrand();
  const pageBackground = brand.id === "akros" ? "bg-base" : "bg-fill-surface";
  if (resolution.kind !== "live") {
    if (!hasSeveralMarkets()) {
      // Its one market is closed or not set up: the unavailable page, never a shop without proven prices.
      throw new Error(`The Czech market is ${resolution.kind}`);
    }
    // Unknown locale (root 404 status) or an inactive market: no catalog, cart or market data.
    return (
      <html
        className={`${inter.variable} light ${pageBackground}`}
        data-scroll-behavior="smooth"
        data-theme={previewTheme}
        lang={dictionaryLanguage(resolution.locale)}
      >
        <body>
          <StaffSession />
          {themeSelector}
          <SroubshopMarketGate
            brandName={brand.name}
            kind={resolution.kind}
            live={resolution.live}
            locale={resolution.locale}
          />
        </body>
      </html>
    );
  }
  const market = {
    ...toClientMarket(resolution),
    brand: brand.id,
    business: channel === "B2B",
  };
  if (companyPage) {
    return (
      <html className={`${inter.variable} light bg-base`} lang="cs">
        <body>
          <StaffSession />
          <MarketProvider market={market}>{children}</MarketProvider>
        </body>
      </html>
    );
  }
  if (snapshot === null) {
    throw new Error("Missing live navigation");
  }
  const hasPortalCookie = portalCookie(requestHeaders.get("cookie")) !== "";
  const shop = (
    <CatalogProvider snapshot={snapshot}>
      {/* Each market keeps its own carts: B2C and B2B prices differ, and so do ŠroubShop's currencies. */}
      <SessionCartProvider hasPortalCookie={hasPortalCookie} storageScope={market.marketCode}>
        {children}
        <CartNotifications />
        <Suspense fallback={null}>
          <NavigationProgress />
        </Suspense>
      </SessionCartProvider>
    </CatalogProvider>
  );
  return (
    <html
      className={`${inter.variable} light ${pageBackground}`}
      data-scroll-behavior="smooth"
      data-theme={previewTheme}
      lang={market.locale}
    >
      <body
        data-sf-cart-admission={hasPortalCookie && !path.startsWith("/kosik") ? "" : undefined}
        data-sf-cart-quote={hasPortalCookie && path.startsWith("/kosik") ? "" : undefined}
        data-sf-guest={hasPortalCookie ? undefined : ""}
      >
        <StaffSession />
        {themeSelector}
        <BrandProvider brand={toClientBrand(brand, market.locale)}>
          {hasSeveralMarkets() ? (
            <SroubshopMarketProvider live={resolution.live} market={market}>
              {shop}
            </SroubshopMarketProvider>
          ) : (
            <MarketProvider market={market}>{shop}</MarketProvider>
          )}
        </BrandProvider>
      </body>
    </html>
  );
};

export default RootLayout;
