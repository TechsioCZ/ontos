import "server-only";
import { createOperation } from "@ontos/storefront-runtime";
import { inChannel } from "./channel";
import { createMarketReadOperation, loadMarketDirectory, selectMarketEntry } from "./market";
import type { MarketDirectory } from "./market";
import { DEFAULT_MARKET_LOCALE } from "./market-locale";
import { storefrontRuntime } from "./runtime";

/** The market the warm-up opens the shop in, as OntOS lists them. */
export type WarmMarket =
  | { readonly kind: "live"; readonly locale: string }
  /** Only suspended markets, or ones outside their validity: the shop answers with its "unavailable" page. */
  | { readonly kind: "closed"; readonly locale: string }
  /** No market at all, which mostly means a wrong company or application id. */
  | { readonly kind: "missing" };

/** The Czech market when it is live, else any live one. */
export const warmMarketOf = (directory: MarketDirectory): WarmMarket => {
  const locales = directory.entries
    .map(({ locale }) => locale)
    .toSorted((a, b) => Number(b === DEFAULT_MARKET_LOCALE) - Number(a === DEFAULT_MARKET_LOCALE));
  const live = locales.find((locale) => selectMarketEntry(locale, directory).kind === "live");
  if (live !== undefined) {
    return { kind: "live", locale: live };
  }
  const closed = locales.at(0);
  return closed === undefined ? { kind: "missing" } : { kind: "closed", locale: closed };
};

/**
 * Asks OntOS itself until the shop has opened, so that no kept answer delays it; afterwards the directory every visitor
 * shares.
 */
export const readWarmMarket = async (open: boolean): Promise<WarmMarket> =>
  await inChannel("B2C", async () => {
    const operation = storefrontRuntime.runSync(createOperation());
    try {
      return warmMarketOf(
        open
          ? await createMarketReadOperation({ operation }).directory()
          : await loadMarketDirectory({ operation }),
      );
    } finally {
      operation.dispose();
    }
  });
