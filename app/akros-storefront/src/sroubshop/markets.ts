import "server-only";
import { isOperationError } from "@ontos/storefront-runtime";
import type { StoreCurrency } from "@/lib/format";
import type { OperationOptions } from "@/ontos/gateway";
import { createMarketReadOperation, resolveMarketEntry, selectMarketEntry } from "@/ontos/market";
import type {
  ActiveMarketResolution,
  MarketReadOperation,
  ResolutionOutcome,
  StorefrontMarketEntry,
} from "@/ontos/market";

/** A market a customer can open now (switcher, hreflang, 404 / unavailable pages). */
export interface LiveMarket {
  currency?: StoreCurrency;
  label: string;
  locale: string;
  marketCode: string;
}

export type MarketResolution = ActiveMarketResolution & { live: LiveMarket[] };

/** Markets a customer can open now, with currency when merchandise reports it. */
const liveMarkets = async (
  entries: StorefrontMarketEntry[],
  operation: MarketReadOperation,
): Promise<LiveMarket[]> => {
  const open = entries.filter((entry) => entry.lifecycle === "ACTIVE" && entry.marketEffective);
  const live: LiveMarket[] = open.map(({ label, locale, marketCode }) => ({
    label,
    locale,
    marketCode,
  }));
  let next = 0;
  const worker = async () => {
    if (next < open.length) {
      operation.check();
      const index = next;
      next += 1;
      try {
        const offer = await operation.offer(open[index].marketId);
        live[index].currency = offer.currency;
      } catch (error) {
        operation.check();
        if (isOperationError(error) && (error.kind === "cancelled" || error.kind === "deadline")) {
          throw error;
        }
        // Switcher currencies are optional, including when owner admission is saturated.
      }
      await worker();
    }
  };
  // Start owner work lazily: the number of open markets must not exhaust process admission.
  await Promise.all(Array.from({ length: Math.min(2, open.length) }, worker));
  operation.check();
  return live;
};

/** Proxy routing only. This is a separate operation from the subsequent Next render. */
export const storefrontMarketKind = async (
  locale: string,
  options: OperationOptions = {},
): Promise<ResolutionOutcome> => {
  const operation = createMarketReadOperation(options);
  try {
    const directory = await operation.directory();
    return selectMarketEntry(locale, directory).kind;
  } finally {
    operation.dispose();
  }
};

/** Render chrome and selected market share one directory and the same selected-offer promise. */
export const resolveStorefrontMarket = async (
  locale: string,
  operation?: MarketReadOperation,
): Promise<MarketResolution> => {
  if (operation === undefined) {
    const owned = createMarketReadOperation();
    try {
      return await resolveStorefrontMarket(locale, owned);
    } finally {
      owned.dispose();
    }
  }
  const { entries } = await operation.directory();
  // Required work takes precedence over optional switcher currencies.
  operation.check();
  const [resolution, live] = await Promise.all([
    resolveMarketEntry(locale, { entries }, operation),
    liveMarkets(entries, operation),
  ]);
  return { ...resolution, live };
};
