"use client";
import { usePathname } from "next/navigation";
import { cs } from "@/i18n/cs";
import { GlobalErrorPage } from "@/ontos/global-error-page";
import { DEFAULT_MARKET_LOCALE, splitLocale } from "@/ontos/market-locale";
import { SroubshopGlobalError } from "@/sroubshop/browser";

const GlobalError = ({ reset }: { reset: () => void }) => {
  // No market provider survives a root layout failure: the path locale picks the language.
  const locale = splitLocale(usePathname() ?? "/").locale ?? DEFAULT_MARKET_LOCALE;
  return locale === DEFAULT_MARKET_LOCALE ? (
    <GlobalErrorPage dictionary={cs} lang={locale} reset={reset} />
  ) : (
    <SroubshopGlobalError locale={locale} reset={reset} />
  );
};

export default GlobalError;
