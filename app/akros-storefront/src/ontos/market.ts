import { requestChannel } from "./channel";
import type { Channel } from "./channel";
import "server-only";
// Storefront market resolution (owner: commerce.market-catalog; offer/currency: merchandise).
//   1. `current-market-catalog {at}` (once per operation): associations of this storefront (configured app id), selected channel,
//      effective now, sold by the configured legal entity → the market whose primary locale (supportedLocales[0]) is the path.
//   2. The market's own definition decides: ACTIVE and effective now = live market, SUSPENDED or outside its validity =
//      „dočasně nedostupný“, a locale without an association = unknown (404). (`resolve-commerce-market` needs a
//      trusted-storefront gateway context that the Shell gateway does not issue to the storefront service key.)
//   3. merchandise `storefrontCatalog {marketId}` returns the market's currency and whether its offer is configured.
// Before any market exists (no market of this seller and no association of this storefront), `/cs` serves the Czech CZK catalogue without a market filter; every other
// locale is unknown. As soon as one market or association exists, only the owners' markets are served.
// The path locale is only a selector: nothing a browser sends is used before the owners confirmed it.
import { Option, Schema } from "effect";
import { countriesOfRegion } from "@app/commerce-storefront-api-contracts/jurisdiction-regions";
import { isOperationError } from "@ontos/storefront-runtime";
import { supportsMarket } from "@/brand/market-policy";
import { getConfig } from "./config";
import { createOperation, OntosError, storefrontRead } from "./gateway";
import type { OperationOptions } from "./gateway";
import { isLocaleSegment } from "./market-locale";
import { isStoreCurrency } from "@/lib/format";
import type { StoreCurrency } from "@/lib/format";
import { createSharedReader } from "./shared-read";
import { storefrontRuntime } from "./runtime";

/** Directory and offers change rarely; one owner read per process per minute. */
const MARKET_TTL_MS = 60_000;
const sharedDirectory = createSharedReader<MarketDirectory>();
const sharedOffer = createSharedReader<MarketOffer>();

const NOT_ACTIVE = "not-active";

// Owner references intentionally retain additional fields and partially populated records.
const ownerRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
type OwnerRecord = typeof ownerRecordSchema.Type;
const isOwnerRecord = Schema.is(ownerRecordSchema);
const ownerRows = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));
const rows = <Input>(value: Input): OwnerRecord[] => {
  const entries: readonly unknown[] = Option.getOrElse(ownerRows(value), () => []);
  return entries.filter((entry): entry is OwnerRecord => isOwnerRecord(entry));
};
const recordOf = <Input>(value: Input): OwnerRecord => (isOwnerRecord(value) ? value : {});
const text = <Input>(value: Input): string =>
  Option.getOrElse(Schema.decodeUnknownOption(Schema.String)(value), () => "");

/** One market this storefront is associated with (selected channel, effective now), as the market catalog describes it. */
export interface StorefrontMarketEntry {
  /**
   * The countries the market sells to (ISO 3166-1 alpha-2): its COUNTRY jurisdictions and the member countries of its
   * REGION jurisdictions (`EU`, see `countriesOfRegion`).
   */
  countries: readonly string[];
  /** The market's primary locale for formatting (`cs`, `en-GB`, …). */
  formatLocale: string;
  /** Switcher label: the single country jurisdiction (`CZ`) or the locale (`EN`). */
  label: string;
  lifecycle: "ACTIVE" | "SUSPENDED";
  /** Path segment: language subtag of the primary locale (`cs`, `sk`, `en`, `de`). */
  locale: string;
  marketCode: string;
  /** Effective now by the market's own validity (the association is always effective now). */
  marketEffective: boolean;
  marketId: string;
  marketRef: OwnerRecord;
  sellingLegalEntityRef: OwnerRecord;
  tenantId: string;
}

/** A market a customer can open now (switcher, hreflang, 404 / unavailable pages). */
export interface LiveMarket {
  currency?: StoreCurrency;
  label: string;
  locale: string;
  marketCode: string;
}

/** The resolved market of one request. */
export interface ActiveMarket {
  /** false: merchandise has no offer for this market yet (no products are sold). */
  configured: boolean;
  /** Billing and delivery countries of the market's orders (see StorefrontMarketEntry). */
  countries: readonly string[];
  currency: StoreCurrency;
  formatLocale: string;
  locale: string;
  marketCode: string;
  /** Absent only before any market exists: catalog reads, quotes and orders then carry no `marketId` (CZK). */
  marketId?: string;
}

/** Which storefront this instance is in the market catalog (`getConfig()`: app id and selling legal entity). */
export interface StorefrontIdentity {
  appId: string;
  channel?: Channel;
  legalEntityId: string;
}

export type MarketResolution =
  | { kind: "live"; live: LiveMarket[]; market: ActiveMarket }
  | { kind: typeof NOT_ACTIVE; live: LiveMarket[]; locale: string; marketCode: string }
  | { kind: "unknown"; live: LiveMarket[]; locale: string };

const effectiveAt = <Input>(period: Input, now: number): boolean => {
  if (!isOwnerRecord(period)) {
    return false;
  }
  const startsAt = Date.parse(text(period.startsAt));
  const endsAt =
    period.endsAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(text(period.endsAt));
  return Number.isFinite(startsAt) && startsAt <= now && now < endsAt;
};

/** A COUNTRY jurisdiction is its own code; a REGION (`EU`) stands for the countries the platform defines for it. */
const countriesOf = (market: OwnerRecord): string[] => [
  ...new Set(
    rows(market.jurisdictions).flatMap((entry) => {
      const code = text(entry.code).toUpperCase();
      if (entry.kind === "REGION") {
        return countriesOfRegion(code);
      }
      return entry.kind === "COUNTRY" && /^[A-Z]{2}$/u.test(code) ? [code] : [];
    }),
  ),
];

const labelOf = (countries: readonly string[], locale: string): string =>
  countries.length === 1 ? countries[0] : locale.toUpperCase();

const marketRank = (entry: StorefrontMarketEntry) => (entry.lifecycle === "ACTIVE" ? 0 : 1);

const marketsById = (entries: OwnerRecord[]) => {
  const markets = new Map<string, OwnerRecord>();
  for (const market of entries) {
    if (isOwnerRecord(market.marketRef) && text(market.marketRef.resourceId) !== "") {
      markets.set(text(market.marketRef.resourceId), market);
    }
  }
  return markets;
};

/**
 * Markets of this storefront from a `current-market-catalog` response: active associations of
 * `identity.appId`, selected channel, effective at `now`, sold by `identity.legalEntityId`; retired markets are excluded.
 * Two markets with the same path locale: an ACTIVE one wins, then the lower market code.
 */
export const storefrontMarkets = <Input>(
  catalog: Input,
  now: number,
  { appId, channel = "B2C", legalEntityId }: StorefrontIdentity,
): StorefrontMarketEntry[] => {
  const body = recordOf(catalog);
  const markets = marketsById(rows(body.markets));
  const byLocale = new Map<string, StorefrontMarketEntry>();
  for (const association of rows(body.associations)) {
    const storefront = recordOf(association.storefrontRef);
    const seller = recordOf(association.sellingLegalEntityRef);
    const marketRef = recordOf(association.marketRef);
    const market = markets.get(text(marketRef.resourceId));
    if (
      market === undefined ||
      text(storefront.appId) !== appId ||
      association.channel !== channel ||
      text(seller.resourceId) !== legalEntityId ||
      !effectiveAt(association.effectivePeriod, now) ||
      (market.lifecycle !== "ACTIVE" && market.lifecycle !== "SUSPENDED") ||
      !isOwnerRecord(market.sellingLegalEntityRef) ||
      !isOwnerRecord(market.marketRef)
    ) {
      continue;
    }
    const formatLocale = text(
      Array.isArray(market.supportedLocales) ? market.supportedLocales[0] : undefined,
    );
    const [locale] = formatLocale.split("-");
    if (isLocaleSegment(locale)) {
      const countries = countriesOf(market);
      const entry: StorefrontMarketEntry = {
        countries,
        formatLocale,
        label: labelOf(countries, locale),
        lifecycle: market.lifecycle,
        locale,
        marketCode: text(market.marketCode),
        marketEffective: effectiveAt(market.effectivePeriod, now),
        marketId: text(marketRef.resourceId),
        marketRef: market.marketRef,
        sellingLegalEntityRef: market.sellingLegalEntityRef,
        tenantId: text(storefront.tenantId),
      };
      const held = byLocale.get(locale);
      if (
        held === undefined ||
        marketRank(entry) < marketRank(held) ||
        (marketRank(entry) === marketRank(held) && entry.marketCode < held.marketCode)
      ) {
        byLocale.set(locale, entry);
      }
    }
  }
  return [...byLocale.values()].toSorted((a, b) => a.marketCode.localeCompare(b.marketCode));
};

/**
 * Whether the market catalog knows any market of `identity.legalEntityId` (any lifecycle) or any association of
 * this storefront. Without either, the storefront runs as one Czech CZK market (see UNMARKETED_MARKET).
 */
export const hasMarketData = <Input>(
  catalog: Input,
  { appId, legalEntityId }: StorefrontIdentity,
): boolean => {
  const body = recordOf(catalog);
  return (
    rows(body.markets).some(
      (market) =>
        isOwnerRecord(market.sellingLegalEntityRef) &&
        text(market.sellingLegalEntityRef.resourceId) === legalEntityId,
    ) ||
    rows(body.associations).some(
      (association) =>
        isOwnerRecord(association.storefrontRef) && text(association.storefrontRef.appId) === appId,
    )
  );
};

/** The storefront's only market before any market exists: Czech, CZK, the whole published catalogue. */
export const UNMARKETED_LOCALE = "cs";
const UNMARKETED_MARKET: ActiveMarket = {
  configured: true,
  countries: ["CZ"],
  currency: "CZK",
  formatLocale: "cs-CZ",
  locale: UNMARKETED_LOCALE,
  marketCode: "",
};
const UNMARKETED_LIVE: LiveMarket[] = [
  { currency: UNMARKETED_MARKET.currency, label: "CZ", locale: UNMARKETED_LOCALE, marketCode: "" },
];

/** This storefront's markets; `unmarketed`: no market data exists yet (see hasMarketData). */
export interface MarketDirectory {
  entries: StorefrontMarketEntry[];
  unmarketed: boolean;
}

/** Whether one associated market is open now, from its definition in the market catalog. */
export type ResolutionOutcome = ActiveMarketResolution["kind"];
const outcomeOf = (entry: StorefrontMarketEntry): ResolutionOutcome =>
  entry.lifecycle === "ACTIVE" && entry.marketEffective ? "live" : NOT_ACTIVE;

/** Merchandise market offer summary (`storefrontCatalog.market`). */
export interface MarketOffer {
  configured: boolean;
  currency: StoreCurrency;
}
export const marketOfferOf = <Input>(body: Input, marketId: string): MarketOffer => {
  const market = isOwnerRecord(body) && isOwnerRecord(body.market) ? body.market : undefined;
  if (
    market === undefined ||
    text(market.marketId) !== marketId ||
    !isStoreCurrency(market.currency)
  ) {
    throw new OntosError(
      "Merchandise returned no market for the storefront catalog",
      502,
      "market_offer_malformed",
    );
  }
  return { configured: market.configured !== false, currency: market.currency };
};

/** Read the directory at this operation's instant; a denial is never proof of an empty installation. */
const loadMarketDirectory = async (options: OperationOptions): Promise<MarketDirectory> => {
  const now = Date.now();
  const channel = await requestChannel();
  const { appId, legalEntityId } = getConfig(channel);
  const identity: StorefrontIdentity = { appId, channel, legalEntityId };
  // Only the owner's empty catalog proves a pre-market installation; any refusal is surfaced, never widened.
  const body = await storefrontRead(
    "/catalog-reads/market-catalog",
    { at: new Date(now).toISOString() },
    options,
  );
  return {
    entries: storefrontMarkets(body, now, identity).filter(({ locale }) => supportsMarket(locale)),
    unmarketed: channel === "B2C" && !hasMarketData(body, identity),
  };
};

/** Read market currency and offer state without loading products or category trees. */
const loadMarketOffer = async (marketId: string, options: OperationOptions): Promise<MarketOffer> =>
  marketOfferOf(
    await storefrontRead(
      "/merchandise/records",
      {
        view: {
          storefront: true,
          storefrontCatalog: { includeCategories: false, marketId, mode: "categories" },
        },
      },
      options,
    ),
    marketId,
  );

/** Directory and offers are shared process-wide for MARKET_TTL_MS (see shared-read.ts); a failure is never kept. */
export const createMarketReadOperation = (options: OperationOptions = {}) => {
  const parent = options.operation;
  const owned = parent === undefined || options.signal !== undefined;
  const operation =
    parent === undefined || options.signal !== undefined
      ? storefrontRuntime.runSync(
          createOperation({
            parent: options.operation,
            signal: options.operation
              ? AbortSignal.any([
                  options.operation.signal,
                  ...(options.signal ? [options.signal] : []),
                ])
              : options.signal,
          }),
        )
      : parent;
  let directory: Promise<MarketDirectory> | undefined;
  const offers = new Map<string, Promise<MarketOffer>>();
  return {
    check: () => operation.check(),
    directory: async () => {
      operation.check();
      directory ??= sharedDirectory(
        "market:directory",
        MARKET_TTL_MS,
        async (detached) => await loadMarketDirectory({ operation: detached }),
        { caller: operation, stale: true },
      );
      return await directory;
    },
    dispose: () => {
      if (owned) {
        operation.dispose();
      }
    },
    offer: async (marketId: string) => {
      operation.check();
      const held = offers.get(marketId);
      if (held !== undefined) {
        return await held;
      }
      const offer = sharedOffer(
        `market:offer:${marketId}`,
        MARKET_TTL_MS,
        async (detached) => await loadMarketOffer(marketId, { operation: detached }),
        { caller: operation, stale: true },
      );
      offers.set(marketId, offer);
      return await offer;
    },
  };
};
export type MarketReadOperation = ReturnType<typeof createMarketReadOperation>;
export type ActiveMarketResolution =
  | { kind: "live"; market: ActiveMarket }
  | { kind: typeof NOT_ACTIVE; locale: string; marketCode: string }
  | { kind: "unknown"; locale: string };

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
  if (!supportsMarket(locale)) {
    return "unknown";
  }
  const operation = createMarketReadOperation(options);
  try {
    const directory = await operation.directory();
    if (directory.unmarketed) {
      return locale === UNMARKETED_LOCALE ? "live" : "unknown";
    }
    const entry = directory.entries.find((candidate) => candidate.locale === locale);
    return entry === undefined ? "unknown" : outcomeOf(entry);
  } finally {
    operation.dispose();
  }
};

const resolveMarketEntry = async (
  locale: string,
  { entries, unmarketed }: MarketDirectory,
  operation: MarketReadOperation,
): Promise<ActiveMarketResolution> => {
  if (unmarketed) {
    return locale === UNMARKETED_LOCALE
      ? { kind: "live", market: UNMARKETED_MARKET }
      : { kind: "unknown", locale };
  }
  const entry = isLocaleSegment(locale)
    ? entries.find((candidate) => candidate.locale === locale)
    : undefined;
  if (entry === undefined) {
    return { kind: "unknown", locale };
  }
  if (outcomeOf(entry) === NOT_ACTIVE) {
    return { kind: NOT_ACTIVE, locale, marketCode: entry.marketCode };
  }
  const offer = await operation.offer(entry.marketId);
  return {
    kind: "live",
    market: {
      configured: offer.configured,
      countries: entry.countries,
      currency: offer.currency,
      formatLocale: entry.formatLocale,
      locale: entry.locale,
      marketCode: entry.marketCode,
      marketId: entry.marketId,
    },
  };
};

/** API reads need only the selected offer, never the switcher's all-market fanout. */
export const resolveActiveStorefrontMarket = async (
  locale: string,
  operation?: MarketReadOperation,
): Promise<ActiveMarketResolution> => {
  if (operation === undefined) {
    const owned = createMarketReadOperation();
    try {
      return await resolveActiveStorefrontMarket(locale, owned);
    } finally {
      owned.dispose();
    }
  }
  const { entries, unmarketed } = await operation.directory();
  return await resolveMarketEntry(locale, { entries, unmarketed }, operation);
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
  const { entries, unmarketed } = await operation.directory();
  // Required work takes precedence over optional switcher currencies.
  operation.check();
  const resolution = await resolveMarketEntry(locale, { entries, unmarketed }, operation);
  const live = unmarketed ? UNMARKETED_LIVE : await liveMarkets(entries, operation);
  return { ...resolution, live };
};
