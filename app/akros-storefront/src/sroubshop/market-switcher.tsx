"use client";
import { useSearchParams } from "next/navigation";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { useDictionary, useMarket, useStorePathname } from "@/ontos/market-context";
import { marketLabel } from "./market-label";
import { sameRouteIn } from "./market-locale";
import type { LiveMarket } from "./markets";

/**
 * Compact header switcher of the live markets („CZ · Kč“, „SK · €“, „EN · €“). Each link opens the same page with the
 * same query (search, filters, sort, pagination) in the other market's own words as a full page load (each market has its own offer, prices, currency and carts); a product or
 * category shown under another language's slug is moved to that language's slug by the proxy in the same request.
 */
export const MarketSwitcher = ({ live }: { live: readonly LiveMarket[] }) => {
  const market = useMarket();
  const dictionary = useDictionary();
  const storePath = useStorePathname();
  const query = useSearchParams()?.toString() ?? "";
  if (!market || live.length < 2) {
    return null;
  }
  return (
    <nav
      aria-label={dictionary.market.switcherLabel}
      className="flex items-center"
      data-sf-market-switcher=""
    >
      {live.map((entry) => (
        <LinkButton
          appearance="ghost"
          aria-current={entry.locale === market.locale ? "page" : undefined}
          className="leading-(--text-sm--line-height)"
          href={sameRouteIn(storePath, query, entry.locale)}
          hrefLang={entry.locale}
          key={entry.locale}
          lang={entry.locale}
          severity="secondary"
          size="sm"
        >
          {marketLabel(entry)}
        </LinkButton>
      ))}
    </nav>
  );
};
