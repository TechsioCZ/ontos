import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import type {
  MarketOffer,
  MarketReadOperation,
  createMarketReadOperation,
  marketOfferOf,
  resolveActiveStorefrontMarket,
  storefrontMarkets,
} from "@/ontos/market";
import type { resolveStorefrontMarket, storefrontMarketKind } from "@/sroubshop/markets";

import { createCheckoutDraft, validateAddresses } from "@/features/checkout/checkout-state";

import { browserAt, serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import {
  OWNER_DOUBLE_PATH,
  TEST_ACCESS_TOKEN,
  relayedAnswer,
  relayedRequest,
  stubStorefrontClient,
  withAccessToken,
} from "../support/owner-relay";

const AKROS = "71000000-0000-4000-8000-000000000024";
/** The 27 EU member states (ISO 3166-1 alpha-2) the EU region stands for. */
const EU_MEMBER_STATES = [
  "AT",
  "BE",
  "BG",
  "CY",
  "CZ",
  "DE",
  "DK",
  "EE",
  "ES",
  "FI",
  "FR",
  "GR",
  "HR",
  "HU",
  "IE",
  "IT",
  "LT",
  "LU",
  "LV",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SE",
  "SI",
  "SK",
];
const AKROS_STOREFRONT = { appId: "akros-storefront", legalEntityId: AKROS };
const KAVARNA = "71000000-0000-4000-8000-000000000023";
const TENANT = "70000000-0000-4000-8000-000000000020";
const NOW = Date.parse("2026-11-02T10:00:00Z");

const ref = (resourceType: string, resourceId: string) => ({
  moduleId: "commerce.market-catalog",
  resourceId,
  resourceType: `commerce.market-catalog.${resourceType}`,
  tenantId: TENANT,
});
const seller = (resourceId = AKROS) => ({
  moduleId: "core.identity",
  resourceId,
  resourceType: "core.identity.legal-entity",
  tenantId: TENANT,
});
const market = (
  id: string,
  code: string,
  locales: string[],
  {
    country,
    effectivePeriod = { startsAt: "2026-01-01T00:00:00Z" },
    legalEntity = AKROS,
    lifecycle = "ACTIVE",
  }: {
    country?: string;
    effectivePeriod?: { endsAt?: string; startsAt: string };
    legalEntity?: string;
    lifecycle?: string;
  } = {},
) => ({
  channels: ["B2C"],
  definitionRevisionRef: ref("market-definition-revision", `${id}-r1`),
  effectivePeriod,
  jurisdictions:
    country !== undefined && country !== ""
      ? [{ code: country, kind: "COUNTRY" }]
      : [{ code: "EU", kind: "REGION" }],
  lifecycle,
  marketCode: code,
  marketRef: ref("market", id),
  purpose: code,
  revision: 1,
  sellingLegalEntityRef: seller(legalEntity),
  supportedLocales: locales,
});
const association = (
  marketId: string,
  {
    appId = "akros-storefront",
    channel = "B2C",
    effectivePeriod = { startsAt: "2026-01-01T00:00:00Z" },
    legalEntity = AKROS,
  }: {
    appId?: string;
    channel?: string;
    effectivePeriod?: { endsAt?: string; startsAt: string };
    legalEntity?: string;
  } = {},
) => ({
  associationRef: ref("storefront-association", `${marketId}-a`),
  channel,
  effectivePeriod,
  marketDefinitionRevisionRef: ref("market-definition-revision", `${marketId}-r1`),
  marketRef: ref("market", marketId),
  provenance: { kind: "CONFIGURATION_ACTION", reference: "seed" },
  revision: 1,
  sellingLegalEntityRef: seller(legalEntity),
  storefrontRef: { appId, tenantId: TENANT },
});

const catalog = {
  associations: [
    association("m-cz"),
    association("m-sk"),
    association("m-eu"),
    association("m-pl"),
    // The B2B market is associated for the B2B channel only.
    association("m-b2b", { channel: "B2B" }),
    association("m-kav", { appId: "kavarna-doma-eshop", legalEntity: KAVARNA }),
    // An association that ended before the explicit NOW and the real request time.
    association("m-hu", {
      effectivePeriod: { endsAt: "2026-11-01T00:00:00Z", startsAt: "2026-01-01T00:00:00Z" },
    }),
  ],
  completenessEvidence: {},
  markets: [
    market("m-cz", "AKROS-CZ", ["cs"], { country: "CZ" }),
    market("m-sk", "AKROS-SK", ["sk"], { country: "SK" }),
    market("m-eu", "AKROS-EU", ["en"]),
    market("m-pl", "AKROS-PL", ["pl"], { country: "PL", lifecycle: "SUSPENDED" }),
    market("m-at", "AKROS-AT", ["de"], { country: "AT", lifecycle: "RETIRED" }),
    market("m-b2b", "AKROS-CZ-B2B", ["cs"], { country: "CZ" }),
    market("m-kav", "KAVARNA-CZ", ["cs"], { country: "CZ", legalEntity: KAVARNA }),
    market("m-hu", "AKROS-HU", ["hu"], { country: "HU" }),
  ],
  observedAt: "2026-11-02T10:00:00Z",
};

const currencies = new Map(
  Object.entries({
    "m-cz": "CZK",
    "m-eu": "EUR",
    "m-kav": "CZK",
    "m-sk": "EUR",
  }),
);

const merchandiseCatalog = (marketId: string) => ({
  market: {
    configured: marketId !== "m-eu",
    currency: currencies.get(marketId),
    marketCode: marketId,
    marketId,
  },
  products: [],
});

const GatewayRead = Schema.Struct({
  audience: Schema.String,
  query: Schema.Unknown,
  readName: Schema.String,
});
const OfferQuery = Schema.Struct({
  view: Schema.Struct({ storefrontCatalog: Schema.Struct({ marketId: Schema.String }) }),
});
const CatalogQuery = Schema.Struct({ at: Schema.String });

interface MarketModules {
  createMarketReadOperation: typeof createMarketReadOperation;
  marketOfferOf: typeof marketOfferOf;
  resolveActiveStorefrontMarket: typeof resolveActiveStorefrontMarket;
  resolveStorefrontMarket: typeof resolveStorefrontMarket;
  storefrontMarketKind: typeof storefrontMarketKind;
  storefrontMarkets: typeof storefrontMarkets;
}
let market$: MarketModules;
let network: Awaited<ReturnType<typeof serveHttp>>;
let reads: Schema.Schema.Type<typeof GatewayRead>[];
let catalogBody: Pick<typeof catalog, "associations" | "markets">;
let failure: { _tag?: string; code: string; status: number } | null;
let beforeOffer: ((marketId: string) => Promise<Response | undefined>) | null;
const verifyGatewayRequest = (request: Request) => {
  expect(new URL(request.url).pathname).toBe(OWNER_DOUBLE_PATH);
  expect(request.method).toBe("POST");
  expect(request.headers.get("authorization")).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
};
beforeEach(async () => {
  rstest.resetModules();
  reads = [];
  catalogBody = catalog;
  failure = null;
  beforeOffer = null;
  network = await serveHttp(
    withAccessToken(async (request) => {
      verifyGatewayRequest(request);
      const owner = await relayedRequest(request);
      const body = Schema.decodeUnknownSync(GatewayRead)({
        audience: owner.owner,
        query: owner.body,
        readName: owner.readName,
      });
      reads.push(body);
      // The edge's own refusal of the relay.
      if (failure !== null) {
        return Response.json(failure, { status: failure.status });
      }
      let response: typeof catalogBody | ReturnType<typeof merchandiseCatalog>;
      if (
        body.audience === "commerce-market-catalog" &&
        body.readName === "current-market-catalog"
      ) {
        Schema.decodeUnknownSync(CatalogQuery)(body.query);
        response = catalogBody;
      } else if (body.audience === "merchandise" && body.readName === "records") {
        const {
          view: {
            storefrontCatalog: { marketId },
          },
        } = Schema.decodeUnknownSync(OfferQuery)(body.query);
        const override = await beforeOffer?.(marketId);
        if (override) {
          return await relayedAnswer(override);
        }
        response = merchandiseCatalog(marketId);
      } else {
        throw new Error(`unexpected read ${body.audience}/${body.readName}`);
      }
      return await relayedAnswer(Response.json(response));
    }),
  );
  browserAt(network.origin);
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", AKROS_STOREFRONT.appId);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", AKROS_STOREFRONT.legalEntityId);
  market$ = { ...(await import("@/ontos/market")), ...(await import("@/sroubshop/markets")) };
});
afterEach(async () => {
  rstest.useRealTimers();
  try {
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});
const catalogReads = () =>
  reads.filter(({ readName }) => readName === "current-market-catalog").length;

/** An EU market order billed to `country`. */
const orderTo = (country: string, postalCode: string) => ({
  ...createCheckoutDraft(),
  billing: {
    city: country === "DE" ? "Berlin" : "Praha",
    country,
    firstName: "Eva",
    lastName: "Novak",
    phone: country === "DE" ? "+4930123456" : "+420601123456",
    postalCode,
    street: "Hauptstraße 1",
  },
  email: "eva@example.test",
});

describe("storefront market directory", () => {
  it("keeps only this storefront's B2C associations of the AKROS seller that are effective now", () => {
    const entries = market$.storefrontMarkets(catalog, NOW, AKROS_STOREFRONT);
    expect(
      entries.map((entry) => [entry.marketCode, entry.locale, entry.lifecycle, entry.label]),
    ).toEqual([
      ["AKROS-CZ", "cs", "ACTIVE", "CZ"],
      ["AKROS-EU", "en", "ACTIVE", "EN"],
      ["AKROS-PL", "pl", "SUSPENDED", "PL"],
      ["AKROS-SK", "sk", "ACTIVE", "SK"],
    ]);
    // A market sells to its COUNTRY jurisdictions and to the member states of its EU region.
    expect(entries.map((entry) => [entry.marketCode, entry.countries])).toEqual([
      ["AKROS-CZ", ["CZ"]],
      ["AKROS-EU", EU_MEMBER_STATES],
      ["AKROS-PL", ["PL"]],
      ["AKROS-SK", ["SK"]],
    ]);
  });

  it("offers the EU market (/en) every member state and accepts a German and a Czech address", () => {
    const eu = market$
      .storefrontMarkets(catalog, NOW, AKROS_STOREFRONT)
      .find((entry) => entry.locale === "en");
    expect(eu?.countries).toEqual(EU_MEMBER_STATES);
    const countries = eu?.countries ?? [];
    expect(validateAddresses(orderTo("DE", "10115"), countries)).toEqual({});
    expect(validateAddresses(orderTo("CZ", "110 00"), countries)).toEqual({});
    expect(validateAddresses(orderTo("CH", "8001"), countries)).toHaveProperty("billing.country");
  });

  it("uses the language subtag of the primary locale as the path and prefers an active market", () => {
    const entries = market$.storefrontMarkets(
      {
        associations: [association("m-de-old"), association("m-de")],
        markets: [
          market("m-de-old", "AKROS-AT", ["de-AT", "en"], { lifecycle: "SUSPENDED" }),
          market("m-de", "AKROS-DE", ["de-DE"]),
        ],
      },
      NOW,
      AKROS_STOREFRONT,
    );
    expect(entries).toEqual([
      expect.objectContaining({ formatLocale: "de-DE", locale: "de", marketCode: "AKROS-DE" }),
    ]);
  });

  it("keeps partially populated references, optional labels, and missing metadata usable", () => {
    const marketRef = { ownerExtension: { published: true }, resourceId: "partial" };
    const sellingLegalEntityRef = {};
    const entries = market$.storefrontMarkets(
      {
        associations: [
          {
            channel: "B2C",
            effectivePeriod: { startsAt: "2026-01-01" },
            marketRef: { resourceId: "partial" },
            sellingLegalEntityRef: { resourceId: AKROS },
            storefrontRef: { appId: AKROS_STOREFRONT.appId },
          },
        ],
        markets: [
          {
            effectivePeriod: { startsAt: "2026-01-01" },
            jurisdictions: [null, { code: 123, kind: "COUNTRY" }],
            lifecycle: "ACTIVE",
            marketRef,
            sellingLegalEntityRef,
            supportedLocales: ["cs-CZ", null],
          },
        ],
      },
      NOW,
      AKROS_STOREFRONT,
    );
    expect(entries).toEqual([
      {
        // Malformed jurisdictions name no country.
        countries: [],
        formatLocale: "cs-CZ",
        label: "CS",
        lifecycle: "ACTIVE",
        locale: "cs",
        marketCode: "",
        marketEffective: true,
        marketId: "partial",
        marketRef,
        sellingLegalEntityRef,
        tenantId: "",
      },
    ]);
    expect(entries[0]?.marketRef).toBe(marketRef);
    expect(entries[0]?.sellingLegalEntityRef).toBe(sellingLegalEntityRef);
  });

  it("keeps market selection separate from its own validity, with exclusive period ends", () => {
    const entries = market$.storefrontMarkets(
      {
        associations: [association("expired"), association("invalid")],
        markets: [
          market("expired", "A", ["cs"], {
            effectivePeriod: { endsAt: new Date(NOW).toISOString(), startsAt: "2026-01-01" },
          }),
          market("invalid", "B", ["sk"], { effectivePeriod: { startsAt: "not-a-date" } }),
        ],
      },
      NOW,
      AKROS_STOREFRONT,
    );
    expect(entries.map(({ locale, marketEffective }) => ({ locale, marketEffective }))).toEqual([
      { locale: "cs", marketEffective: false },
      { locale: "sk", marketEffective: false },
    ]);
  });

  it("takes the last definition for an id and the lower code for equal-lifecycle locales", () => {
    const entries = market$.storefrontMarkets(
      {
        associations: [association("duplicate"), association("first"), association("winner")],
        markets: [
          market("duplicate", "OLD", ["cs"]),
          market("duplicate", "NEW", ["sk"]),
          market("first", "Z", ["cs"]),
          market("winner", "A", ["cs"]),
        ],
      },
      NOW,
      AKROS_STOREFRONT,
    );
    expect(entries.map(({ locale, marketCode }) => [marketCode, locale])).toEqual([
      ["A", "cs"],
      ["NEW", "sk"],
    ]);
  });

  it("ignores malformed market and association rows", () => {
    expect(
      market$.storefrontMarkets(
        { associations: [null, false, []], markets: [null, false, []] },
        NOW,
        AKROS_STOREFRONT,
      ),
    ).toEqual([]);
  });
});

describe("configured storefront identity", () => {
  it("selects the markets of the configured app id and selling legal entity", async () => {
    rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "kavarna-doma-eshop");
    rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", KAVARNA);
    const resolution = await market$.resolveStorefrontMarket("cs");
    expect(resolution.kind === "live" && resolution.market.marketCode).toBe("KAVARNA-CZ");
    expect(resolution.live.map((entry) => entry.marketCode)).toEqual(["KAVARNA-CZ"]);
    expect(await market$.storefrontMarketKind("sk")).toBe("unknown");
  });

  it("ignores this seller's markets associated with another storefront application", () => {
    expect(
      market$.storefrontMarkets(catalog, NOW, { appId: "other-storefront", legalEntityId: AKROS }),
    ).toEqual([]);
  });
});

describe("market resolution", () => {
  it("serves AKROS its Czech market alone, whatever other markets the owner lists or a request names", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    const { getActiveMarket, getMarketResolution } = await import("@/ontos/active-market");
    const request = nextRequest(`${network.origin}/cs`, {
      headers: { "x-akros-market-locale": "sk" },
    });
    try {
      const czech = { currency: "CZK", locale: "cs", marketCode: "AKROS-CZ", marketId: "m-cz" };
      expect(await request.run(getMarketResolution)).toMatchObject({
        kind: "live",
        live: [],
        market: czech,
      });
      expect(await request.run(() => getActiveMarket())).toMatchObject(czech);
    } finally {
      await request.close();
    }
    // The directory and the one Czech offer, shared by both.
    expect(reads).toHaveLength(2);
    expect(await market$.resolveActiveStorefrontMarket("sk")).toEqual({
      kind: "unknown",
      locale: "sk",
    });
  });

  it("resolves a live market with its merchandise currency and offer state", async () => {
    const startedAt = Date.now();
    const resolution = await market$.resolveStorefrontMarket("sk");
    const completedAt = Date.now();
    expect(resolution).toEqual({
      kind: "live",
      live: [
        { currency: "CZK", label: "CZ", locale: "cs", marketCode: "AKROS-CZ" },
        { currency: "EUR", label: "EN", locale: "en", marketCode: "AKROS-EU" },
        { currency: "EUR", label: "SK", locale: "sk", marketCode: "AKROS-SK" },
      ],
      market: {
        configured: true,
        countries: ["SK"],
        currency: "EUR",
        formatLocale: "sk",
        locale: "sk",
        marketCode: "AKROS-SK",
        marketId: "m-sk",
      },
    });
    await network.idle();
    const directoryRead = reads.find(({ readName }) => readName === "current-market-catalog");
    expect(directoryRead).toMatchObject({
      audience: "commerce-market-catalog",
      readName: "current-market-catalog",
    });
    const { at } = Schema.decodeUnknownSync(CatalogQuery)(directoryRead?.query);
    expect(new Date(at).toISOString()).toBe(at);
    expect(Date.parse(at)).toBeGreaterThanOrEqual(startedAt);
    expect(Date.parse(at)).toBeLessThanOrEqual(completedAt);
    expect(reads.map(({ audience, readName }) => `${audience}/${readName}`)).not.toContain(
      "commerce-market-catalog/resolve-commerce-market",
    );
  });

  it("reports a market without a configured offer", async () => {
    const resolution = await market$.resolveStorefrontMarket("en");
    expect(resolution.kind === "live" && resolution.market).toMatchObject({
      configured: false,
      currency: "EUR",
    });
  });

  it("reads offer metadata without executing product pages or category trees", async () => {
    const resolution = await market$.resolveStorefrontMarket("cs");
    expect(resolution.kind === "live" && resolution.market.currency).toBe("CZK");
    expect(resolution.live.map(({ currency, locale }) => ({ currency, locale }))).toEqual([
      { currency: "CZK", locale: "cs" },
      { currency: "EUR", locale: "en" },
      { currency: "EUR", locale: "sk" },
    ]);
    const offers = reads.filter(({ audience }) => audience === "merchandise");
    expect(offers).toHaveLength(3);
    for (const { query } of offers) {
      const {
        view: {
          storefrontCatalog: { marketId },
        },
      } = Schema.decodeUnknownSync(OfferQuery)(query);
      expect(query).toEqual({
        view: {
          storefront: true,
          storefrontCatalog: { includeCategories: false, marketId, mode: "categories" },
        },
      });
    }
  });

  it("reports a suspended market as temporarily unavailable, listing the live markets", async () => {
    const resolution = await market$.resolveStorefrontMarket("pl");
    expect(resolution).toMatchObject({ kind: "not-active", locale: "pl", marketCode: "AKROS-PL" });
    expect(resolution.live.map((entry) => entry.locale)).toEqual(["cs", "en", "sk"]);
    expect(await market$.storefrontMarketKind("pl")).toBe("not-active");
  });

  it.each([
    ["de", "a retired market without an association"],
    ["hu", "a market whose association ended"],
    ["fr", "a locale no market uses"],
    ["", "a request without a locale"],
  ])("treats %s (%s) as unknown", async (locale: string) => {
    const resolution = await market$.resolveStorefrontMarket(locale);
    expect(resolution.kind).toBe("unknown");
    expect(resolution.live.map((entry) => entry.locale)).toEqual(["cs", "en", "sk"]);
  });

  it("reuses one directory and one selected offer across concurrent active and switcher reads", async () => {
    const operation = market$.createMarketReadOperation();
    const [active, chrome] = await Promise.all([
      market$.resolveActiveStorefrontMarket("sk", operation),
      market$.resolveStorefrontMarket("sk", operation),
    ]);
    expect(active.kind === "live" && active.market.currency).toBe("EUR");
    expect(chrome.kind).toBe("live");
    expect(catalogReads()).toBe(1);
    expect(reads.filter(({ audience }) => audience === "merchandise")).toHaveLength(3);
    expect(
      reads.filter(
        ({ audience, query }) =>
          audience === "merchandise" &&
          Schema.decodeUnknownSync(OfferQuery)(query).view.storefrontCatalog.marketId === "m-sk",
      ),
    ).toHaveLength(1);
  });

  it("shares the directory and the offer between the bundles of one process", async () => {
    // The proxy, the pages and the route handlers each evaluate their own copy of this module.
    await market$.resolveActiveStorefrontMarket("sk");
    rstest.resetModules();
    const bundle = {
      ...(await import("@/ontos/market")),
      ...(await import("@/sroubshop/markets")),
    };
    expect(bundle.resolveActiveStorefrontMarket).not.toBe(market$.resolveActiveStorefrontMarket);
    expect(await bundle.storefrontMarketKind("sk")).toBe("live");
    expect(await bundle.resolveActiveStorefrontMarket("sk")).toMatchObject({ kind: "live" });
    expect(reads).toHaveLength(2);
  });

  it("resolves API active-market reads without reading other markets' offers", async () => {
    const { getActiveMarket } = await import("@/ontos/active-market");
    const request = nextRequest(`${network.origin}/api/ontos/cart`, {
      headers: { "x-akros-market-locale": "sk" },
    });
    try {
      expect(await request.run(() => getActiveMarket())).toMatchObject({
        // The market sells to its COUNTRY jurisdictions.
        countries: ["SK"],
        currency: "EUR",
        marketId: "m-sk",
      });
    } finally {
      await request.close();
    }
    expect(reads).toHaveLength(2);
    expect(reads[1]?.query).toMatchObject({ view: { storefrontCatalog: { marketId: "m-sk" } } });
  });

  it.each([
    ["fr", 404],
    ["pl", 409],
  ])(
    "preserves API refusal for locale %s without offer reads",
    async (locale: string, status: number) => {
      const { getActiveMarket } = await import("@/ontos/active-market");
      const request = nextRequest(`${network.origin}/api/ontos/cart`, {
        headers: { "x-akros-market-locale": locale },
      });
      try {
        await expect(request.run(() => getActiveMarket())).rejects.toMatchObject({ status });
      } finally {
        await request.close();
      }
      expect(reads).toHaveLength(1);
      expect(catalogReads()).toBe(1);
    },
  );

  it("keeps the selected market when an optional offer is unavailable", async () => {
    beforeOffer = async (marketId) =>
      marketId === "m-eu"
        ? Response.json({ code: "offer_unavailable" }, { status: 503 })
        : undefined;
    const resolution = await market$.resolveStorefrontMarket("sk");
    expect(resolution).toMatchObject({
      kind: "live",
      market: { currency: "EUR", marketId: "m-sk" },
    });
    expect(resolution.live).toContainEqual({ label: "EN", locale: "en", marketCode: "AKROS-EU" });
  });

  it("starts the selected offer first and bounds lazy switcher offer work", async () => {
    const locales = ["cs", "sk", "en", "de", "fr", "hu", "it", "es"];
    const entries = market$.storefrontMarkets(
      {
        associations: locales.map((locale) => association(`m-${locale}`)),
        markets: locales.map((locale) => market(`m-${locale}`, `AKROS-${locale}`, [locale])),
      },
      NOW,
      AKROS_STOREFRONT,
    );
    const started = Promise.withResolvers<null>();
    const release = Promise.withResolvers<null>();
    const calls: string[] = [];
    let active = 0;
    let peak = 0;
    const offers = new Map<string, Promise<MarketOffer>>();
    const operation: MarketReadOperation = {
      check: () => {},
      directory: async () => ({ entries }),
      dispose: () => {},
      offer: (id) => {
        const held = offers.get(id);
        if (held) {
          return held;
        }
        calls.push(id);
        const result = (async (): Promise<MarketOffer> => {
          if (id !== "m-sk") {
            active += 1;
            peak = Math.max(peak, active);
            if (active === 2) {
              started.resolve(null);
            }
            await release.promise;
            active -= 1;
          }
          return { configured: true, currency: "EUR" };
        })();
        offers.set(id, result);
        return result;
      },
    };
    const pending = market$.resolveStorefrontMarket("sk", operation);
    try {
      await started.promise;
      expect(calls[0]).toBe("m-sk");
      expect(active).toBeLessThanOrEqual(2);
    } finally {
      release.resolve(null);
    }
    const result = await pending;
    expect(peak).toBeLessThanOrEqual(2);
    expect(calls).toHaveLength(locales.length);
    expect(result.live).toHaveLength(locales.length);
    expect(result.live.every(({ currency }) => currency === "EUR")).toBe(true);
  });

  it.each(["overloaded", "body_oversize"] as const)(
    "does not fail the selected market on an optional %s",
    async (kind: "overloaded" | "body_oversize") => {
      const { OperationError } = await import("@ontos/storefront-runtime");
      const operation = market$.createMarketReadOperation();
      await market$.resolveActiveStorefrontMarket("sk", operation);
      const { offer } = operation;
      operation.offer = (id) =>
        id === "m-eu" ? Promise.reject(new OperationError(kind)) : offer(id);
      try {
        const result = await market$.resolveStorefrontMarket("sk", operation);
        expect(result).toMatchObject({
          kind: "live",
          market: { currency: "EUR", marketId: "m-sk" },
        });
        expect(result.live).toContainEqual({ label: "EN", locale: "en", marketCode: "AKROS-EU" });
      } finally {
        operation.dispose();
      }
    },
  );

  it.each(["cancelled", "deadline"] as const)(
    "propagates caller %s while optional offers are pending",
    async (kind: "cancelled" | "deadline") => {
      const { createOperation } = await import("@ontos/storefront-runtime");
      const { storefrontRuntime } = await import("@/ontos/runtime");
      const lifetime = storefrontRuntime.runSync(createOperation());
      const operation = market$.createMarketReadOperation({ operation: lifetime });
      const started = Promise.withResolvers<null>();
      const release = Promise.withResolvers<null>();
      beforeOffer = async (id) => {
        if (id !== "m-sk") {
          started.resolve(null);
          await release.promise;
        }
      };
      const pending = market$.resolveStorefrontMarket("sk", operation);
      const rejected = (async () => {
        try {
          return await pending;
        } catch (error) {
          return error;
        }
      })();
      try {
        await started.promise;
        lifetime.abort(kind);
        expect(await rejected).toMatchObject({ kind });
      } finally {
        release.resolve(null);
        lifetime.dispose();
      }
    },
  );

  it.each(["cancelled", "deadline"] as const)(
    "preserves %s classification through routing, API, and render entrypoints",
    async (kind: "cancelled" | "deadline") => {
      const { createOperation } = await import("@ontos/storefront-runtime");
      const { storefrontRuntime } = await import("@/ontos/runtime");
      const lifetime = storefrontRuntime.runSync(createOperation());
      const operation = market$.createMarketReadOperation({ operation: lifetime });
      lifetime.abort(kind);
      try {
        await expect(
          market$.storefrontMarketKind("cs", { operation: lifetime }),
        ).rejects.toMatchObject({ kind });
        await expect(market$.resolveActiveStorefrontMarket("cs", operation)).rejects.toMatchObject({
          kind,
        });
        await expect(market$.resolveStorefrontMarket("cs", operation)).rejects.toMatchObject({
          kind,
        });
        expect(reads).toHaveLength(0);
      } finally {
        lifetime.dispose();
      }
    },
  );

  it("retains a failed directory promise only within its operation", async () => {
    const operation = market$.createMarketReadOperation();
    failure = { code: "denied", status: 403 };
    const first = operation.directory();
    const concurrent = operation.directory();
    await Promise.all([
      expect(first).rejects.toMatchObject({ status: 403 }),
      expect(concurrent).rejects.toMatchObject({ status: 403 }),
    ]);
    failure = null;
    await expect(operation.directory()).rejects.toMatchObject({ status: 403 });
    expect(catalogReads()).toBe(1);
    expect(await market$.resolveActiveStorefrontMarket("cs")).toMatchObject({ kind: "live" });
    expect(catalogReads()).toBe(2);
  });

  it("retains a failed selected offer promise within the operation, then reads fresh next time", async () => {
    const operation = market$.createMarketReadOperation();
    await operation.directory();
    failure = { code: "offer-denied", status: 403 };
    const first = operation.offer("m-sk");
    const concurrent = operation.offer("m-sk");
    await Promise.all([
      expect(first).rejects.toMatchObject({ status: 403 }),
      expect(concurrent).rejects.toMatchObject({ status: 403 }),
    ]);
    failure = null;
    await expect(market$.resolveStorefrontMarket("sk", operation)).rejects.toMatchObject({
      status: 403,
    });
    expect(
      reads.filter(
        ({ audience, query }) =>
          audience === "merchandise" &&
          Schema.decodeUnknownSync(OfferQuery)(query).view.storefrontCatalog.marketId === "m-sk",
      ),
    ).toHaveLength(1);
    expect(await market$.resolveActiveStorefrontMarket("sk")).toMatchObject({ kind: "live" });
  });

  it("requires merchandise to answer for the requested market in a supported currency", async () => {
    expect(
      market$.marketOfferOf({ market: { currency: "EUR", marketId: "m-sk" } }, "m-sk"),
    ).toEqual({
      configured: true,
      currency: "EUR",
    });
    expect(
      market$.marketOfferOf(
        { market: { configured: null, currency: "EUR", marketId: "m-sk" } },
        "m-sk",
      ),
    ).toEqual({ configured: true, currency: "EUR" });
    expect(
      market$.marketOfferOf(
        { market: { configured: false, currency: "EUR", marketId: "m-sk" } },
        "m-sk",
      ),
    ).toEqual({ configured: false, currency: "EUR" });
    await expect(
      Promise.try(() =>
        market$.marketOfferOf({ market: { currency: "EUR", marketId: "other" } }, "m-sk"),
      ),
    ).rejects.toMatchObject({ code: "market_offer_malformed", status: 502 });
    await expect(
      Promise.try(() => market$.marketOfferOf({ products: [] }, "m-sk")),
    ).rejects.toMatchObject({ code: "market_offer_malformed", status: 502 });
    await expect(
      Promise.try(() =>
        market$.marketOfferOf({ market: { currency: "ZZZ", marketId: "m-sk" } }, "m-sk"),
      ),
    ).rejects.toMatchObject({ code: "market_offer_malformed", status: 502 });
  });
});

describe("before any market exists", () => {
  const empty = { kind: "unknown", live: [], locale: "cs" };
  it("advertises no currency or checkout until the first market is configured", async () => {
    catalogBody = { associations: [], markets: [] };
    expect(await market$.storefrontMarketKind("cs")).toBe("unknown");
    expect(await market$.resolveActiveStorefrontMarket("cs")).toEqual({
      kind: "unknown",
      locale: "cs",
    });
    expect(await market$.resolveStorefrontMarket("cs")).toEqual(empty);
  });
  it("uses the first configured market currency without adding CZK", async () => {
    catalogBody = {
      associations: [association("m-sk")],
      markets: [market("m-sk", "AKROS-SK", ["sk"], { country: "SK" })],
    };
    expect(await market$.resolveStorefrontMarket("sk")).toMatchObject({
      kind: "live",
      market: { currency: "EUR", marketId: "m-sk" },
    });
  });
  it("ignores other sellers' markets and other storefronts' associations", async () => {
    catalogBody = {
      associations: [association("m-kav", { appId: "kavarna-doma-eshop", legalEntity: KAVARNA })],
      markets: [market("m-kav", "KAVARNA-CZ", ["cs"], { country: "CZ", legalEntity: KAVARNA })],
    };
    expect(await market$.resolveStorefrontMarket("cs")).toEqual(empty);
  });

  it("keeps serving the owners' markets once one exists, even if none is live", async () => {
    catalogBody = {
      associations: [],
      markets: [market("m-at", "AKROS-AT", ["de"], { lifecycle: "RETIRED" })],
    };
    expect(await market$.resolveStorefrontMarket("cs")).toEqual({
      kind: "unknown",
      live: [],
      locale: "cs",
    });
  });

  it("reports a market owner outage instead of falling back", async () => {
    failure = { code: "down", status: 503 };
    await expect(market$.resolveStorefrontMarket("cs")).rejects.toMatchObject({
      code: "down",
      status: 503,
    });
    failure = { _tag: "OtherProblem", code: "bad request", status: 400 };
    await expect(market$.resolveStorefrontMarket("cs")).rejects.toMatchObject({
      code: "bad request",
      status: 400,
    });
  });
});
