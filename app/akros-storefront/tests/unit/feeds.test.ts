import { Window } from "happy-dom";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  FEED_NAMES,
  StorefrontFeedRunRequestSchema,
} from "@app/merchandise-storefront-contracts/feed-settings";
import type {
  EffectiveFeedSettingsSchema,
  FeedName,
} from "@app/merchandise-storefront-contracts/feed-settings";
import { StorefrontRecordsAnswerSchema } from "@app/merchandise-storefront-contracts/storefront-records";
import { Schema } from "effect";
import { constVoid } from "effect/Function";
import { afterAll, afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import type { FeedItem } from "@/feeds/catalog-walk";
import { productStructuredOffers } from "@/lib/product-structured-offers";
import { projectProducts } from "@/ontos/catalog-projection";
import type { FeedContext } from "@/feeds/feed-format";
import { googleItem } from "@/feeds/google";
import { heurekaItem } from "@/feeds/heureka";
import { zboziItem } from "@/feeds/zbozi";
import { xmlText } from "@/feeds/feed-format";
import { publishedArticle, publishedEntry } from "../support/content-fixture";
import { isRouteRequest, STOREFRONT_API_PREFIX } from "../support/storefront-api";
import { serveHttp } from "../support/http";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";

const context: FeedContext = {
  brandName: "AKROS",
  channelDescription: "Spojovací materiál",
  countries: ["SK"],
  currency: "EUR",
  locale: "sk",
  origin: "https://shop.test",
};
const variant: FeedItem = {
  backorder: false,
  brand: "Würth & syn",
  categoryTrail: ["Šrouby", "Šrouby DIN 933"],
  currency: "EUR",
  description: "Nerezový šroub A2",
  groupId: "p1",
  id: "item-7904",
  imageSrc: "/obrazky/p1/0f9d2c1e-1111-4111-8111-111111111111",
  inStock: true,
  minimumQuantity: 1,
  path: "/produkt/sroub-din-933-a2?variantDetail=item-7904",
  priceMinor: 12_345,
  productName: "Šroub DIN 933 A2",
  sku: "933A2M6",
  stockCount: 20,
  title: "Šroub DIN 933 A2 M6 x 20",
  unit: "ks",
  unitPriceMinor: 12_345,
};
const browser = new Window();
afterAll(async () => {
  await browser.happyDOM.close();
});
const xmlDocument = (xml: string) =>
  new browser.DOMParser().parseFromString(xml, "application/xml");
const records = (xml: string, tag: string) =>
  Array.from(xmlDocument(xml).querySelectorAll(tag), (element) =>
    Object.fromEntries(
      Array.from(element.children, (child) => [child.tagName.toUpperCase(), child.textContent]),
    ),
  );

const fieldsOf = (xml: string) => {
  const root = xmlDocument(
    `<SHOP xmlns:g="http://base.google.com/ns/1.0">${xml}</SHOP>`,
  ).documentElement;
  const item = root.firstElementChild;
  if (item === null) {
    throw new Error("Missing feed item");
  }
  return Object.fromEntries(
    Array.from(item.children, (child) => [child.tagName.toUpperCase(), child.textContent]),
  );
};
describe("feed serializers", () => {
  it.each([
    ["JPY", "12345"],
    ["USD", "123.45"],
    ["KWD", "12.345"],
  ] as const)("writes Google prices in %s minor units", (currency, price) => {
    expect(
      fieldsOf(googleItem({ ...variant, currency }, { ...context, currency }))["G:PRICE"],
    ).toBe(`${price} ${currency}`);
  });

  it("escapes XML text and drops characters XML cannot carry", () => {
    const value = `a<b>&"c'd`;
    const escaped = xmlText(`${value}\u0001`);
    expect(xmlDocument(`<value>${escaped}</value>`).documentElement.textContent).toBe(value);
  });

  it("writes a Heureka SHOPITEM with the gross price, the market URL and the group", () => {
    const item = heurekaItem(variant, context);
    expect(fieldsOf(item)).toMatchObject({
      CATEGORYTEXT: variant.categoryTrail.join(" | "),
      DELIVERY_DATE: "0",
      DESCRIPTION: variant.description,
      IMGURL: `${context.origin}${variant.imageSrc}`,
      ITEM_ID: variant.id,
      ITEMGROUP_ID: variant.groupId,
      MANUFACTURER: variant.brand,
      PRICE_VAT: "123.45",
      PRODUCT: variant.title,
      PRODUCTNAME: variant.title,
      URL: `${context.origin}/${context.locale}${variant.path}`,
    });
  });

  it("keeps long Symmy IDs distinct on Heureka without changing their links", () => {
    const prefix = "symmy-a3f95890-e43c-4eb3-9580-12145678901";
    const render = (id: string) =>
      heurekaItem(
        { ...variant, groupId: `${prefix}0`, id, path: `/produkt/sroub?variantDetail=${id}` },
        context,
      );
    const first = fieldsOf(render(`${prefix}1`));
    expect(first.ITEM_ID).toMatch(/^[\w-]{1,36}$/u);
    expect(first.ITEMGROUP_ID).toMatch(/^[\w-]{1,36}$/u);
    expect(new URL(first.URL).searchParams.get("variantDetail")).toBe(`${prefix}1`);
    expect(first).toEqual(fieldsOf(render(`${prefix}1`)));
    expect(first.ITEM_ID).not.toBe(fieldsOf(render(`${prefix}2`)).ITEM_ID);
  });

  it("leaves Heureka delivery empty when restocking time is unknown", () => {
    expect(fieldsOf(heurekaItem({ ...variant, inStock: false }, context)).DELIVERY_DATE).toBe("");
  });

  it("writes Zboží.cz delivery as -1 when out of stock", () => {
    expect(fieldsOf(zboziItem({ ...variant, inStock: false }, context)).DELIVERY_DATE).toBe("-1");
  });

  it("limits the same catalogue copy independently for each engine", () => {
    const item = { ...variant, description: "č".repeat(5100) };
    expect(fieldsOf(zboziItem(item, context)).DESCRIPTION).toHaveLength(1024);
    expect(fieldsOf(googleItem(item, context))["G:DESCRIPTION"]).toHaveLength(5000);
    expect(fieldsOf(heurekaItem(item, context)).DESCRIPTION).toHaveLength(item.description.length);
  });

  it("writes a Google item with the market currency, availability and no identifiers", () => {
    const item = googleItem({ ...variant, inStock: false }, context);
    expect(fieldsOf(item)).toMatchObject({
      "G:AVAILABILITY": "out_of_stock",
      "G:IDENTIFIER_EXISTS": "no",
      "G:ITEM_GROUP_ID": variant.groupId,
      "G:LINK": `${context.origin}/${context.locale}${variant.path}`,
      "G:PRICE": "123.45 EUR",
      "G:PRODUCT_TYPE": variant.categoryTrail.join(" > "),
    });
  });

  it.each([
    ["in stock", { backorder: false, inStock: true }, "in_stock"],
    ["orderable without stock", { backorder: true, inStock: false }, "backorder"],
    ["not orderable", { backorder: false, inStock: false }, "out_of_stock"],
  ] as const)("writes Google availability for %s", (_, state, availability) => {
    expect(fieldsOf(googleItem({ ...variant, ...state }, context))["G:AVAILABILITY"]).toBe(
      availability,
    );
  });
});

// Full path: the route resolves the market, walks the owner's catalogue and serves the built feed from memory.
const marketId = "71000000-0000-4000-8000-000000000025";
const legalEntityId = "71000000-0000-4000-8000-000000000024";
const market = { configured: true, currency: "CZK", marketCode: "CZ", marketId };
const skMarket = {
  configured: true,
  currency: "EUR",
  marketCode: "SK",
  marketId: "71000000-0000-4000-8000-000000000099",
};
const categories = [
  { id: "c1", name: "Šrouby", parentId: null, position: 1, slug: "srouby" },
  { id: "c2", name: "Šrouby DIN 933", parentId: "c1", position: 1, slug: "din-933" },
];
const grouped = {
  active: true,
  availability: "IN_STOCK",
  brand: "AKROS",
  categoryId: "c2",
  currency: "CZK",
  description:
    "<p>Nerezový &amp; odolný</p>\n\n<p>Pro <b>venkovní</b> použití.</p><script>ignore()</script>",
  grossPriceMinor: 121,
  id: "p1",
  imageSrc: "/akros/products/product-02.jpg",
  name: "Šroub DIN 933 A2",
  published: true,
  seoDescription: "SEO",
  sku: "933A2",
  slug: "sroub-din-933-a2",
  variantSummary: { count: 3, minGrossPriceMinor: 121, stockOnHand: 20, units: ["ks"] },
  vatRate: 0,
};
const standalone = {
  active: true,
  availability: "OUT_OF_STOCK",
  categoryId: "c1",
  currency: "CZK",
  currentPriceMinor: 1000,
  grossPriceMinor: 1210,
  id: "p2",
  imageSrc: "/akros/products/image-unavailable.svg",
  name: "Podložka <M8>",
  published: true,
  sku: "PODL8",
  slug: "podlozka-m8",
  stockOnHand: 0,
  vatRate: 21,
};
const variantRecords = [
  {
    availability: "IN_STOCK",
    grossPriceMinor: 121,
    id: "v1",
    name: "M6 x 20",
    priceMinor: 121,
    sku: "933A2M6",
    stockOnHand: 20,
  },
  // No price: stays out of every feed.
  { availability: "IN_STOCK", id: "v2", name: "M8 x 20", sku: "933A2M8", stockOnHand: 5 },
  {
    availability: "OUT_OF_STOCK",
    grossPriceMinor: 100,
    id: "v3",
    minimumQuantity: 100,
    name: "M10 x 20",
    priceMinor: 100,
    sku: "933A2M10",
    stockOnHand: 0,
  },
] as const;

const parseCatalogRead = Schema.decodeUnknownSync(
  Schema.Struct({
    view: Schema.Struct({
      storefrontCatalog: Schema.Struct({
        feed: Schema.optionalKey(Schema.String),
        fields: Schema.optionalKey(Schema.String),
        includeCategories: Schema.optionalKey(Schema.Boolean),
        marketId: Schema.optionalKey(Schema.String),
        mode: Schema.optionalKey(Schema.String),
        offset: Schema.optionalKey(Schema.Number),
        pageSize: Schema.optionalKey(Schema.Number),
        productIds: Schema.optionalKey(Schema.Array(Schema.String)),
        storefrontAppId: Schema.optionalKey(Schema.String),
      }),
    }),
  }),
);
const isFeedsRead = Schema.is(
  Schema.Struct({
    view: Schema.Struct({
      storefrontFeeds: Schema.Struct({
        marketId: Schema.String,
        storefrontAppId: Schema.Literal("akros-storefront"),
      }),
    }),
  }),
);
type Settings = typeof EffectiveFeedSettingsSchema.Encoded;
/** What staff saved of each feed beside the defaults. */
const saved = new Map<FeedName, Partial<Settings>>();
/** Staff save the settings of this feed alone. */
const save = (feed: FeedName, settings: Partial<Settings>) => {
  saved.clear();
  saved.set(feed, settings);
};
const effectiveFeeds = (): Settings[] =>
  FEED_NAMES.map((feed) => ({
    active: true,
    categoryMapping: [],
    excludedItems: [],
    feed,
    refreshMinutes: 15,
    sourceDomain: "public",
    // Merchandise leaves out an environment's origin it does not know.
    ...(saved.get(feed)?.sourceDomain !== "environment" && { sourceOrigin: "https://akros.cz" }),
    ...saved.get(feed),
  }));
/** How the edge answers the settings; `null` for as they are saved. */
let settingsOutage: (() => Promise<Response>) | null;
type Recorded = typeof StorefrontFeedRunRequestSchema.Type;
let runs: Recorded[];
/** The edge's answer to a recorded run. */
let recordStatus: number;
type CatalogRead = ReturnType<typeof parseCatalogRead>["view"]["storefrontCatalog"];
let catalogReads: CatalogRead[];
let pageMarket: typeof market | null;
let pageProducts: readonly Schema.JsonObject[] | null;
let beforeRead: () => void;
/** Products the owner answers from an offset. */
let pageLimit: (offset: number) => number;
let locked: string;
// Extra products with variants on the listing page, and how many owner product reads ran at once at most.
let extraGroups: number;
let reading: number;
let mostReading: number;
let network: Awaited<ReturnType<typeof serveHttp>>;

const marketCatalog = () => {
  const entries = [
    { ...market, locale: "cs-CZ" },
    { ...skMarket, locale: "sk-SK" },
  ];
  const sellingLegalEntityRef = { resourceId: legalEntityId };
  const effectivePeriod = { startsAt: "2020-01-01T00:00:00Z" };
  return {
    associations: entries.map((entry) => ({
      channel: "B2C",
      effectivePeriod,
      marketRef: { resourceId: entry.marketId },
      sellingLegalEntityRef,
      storefrontRef: { appId: "akros-storefront", tenantId: "feed-test-tenant" },
    })),
    markets: entries.map((entry) => ({
      effectivePeriod,
      jurisdictions: [{ code: entry.marketCode, kind: "COUNTRY" }],
      lifecycle: "ACTIVE",
      marketCode: entry.marketCode,
      marketRef: { resourceId: entry.marketId },
      sellingLegalEntityRef,
      supportedLocales: [entry.locale],
    })),
  };
};

// Extra products with 1, 2 or 3 variants in turn, every variant sellable.
const extraProduct = (index: number) => {
  const count = (index % 3) + 1;
  return {
    ...grouped,
    id: `p-extra-${index}`,
    slug: `extra-${index}`,
    variantRecords: Array.from({ length: count }, (_, position) => ({
      availability: "IN_STOCK",
      grossPriceMinor: 121,
      id: `e${index}-v${position}`,
      name: `M${position}`,
      priceMinor: 121,
      sku: `E${index}V${position}`,
      stockOnHand: 4,
    })),
    variantSummary: { ...grouped.variantSummary, count },
  };
};

const large = (index: number, count: number) => {
  const product = extraProduct(index);
  const [record] = product.variantRecords;
  return {
    ...product,
    variantRecords: Array.from({ length: count }, (_, position) => ({
      ...record,
      id: `large-${index}-${position}`,
      sku: `L${index}V${position}`,
    })),
    variantSummary: { ...product.variantSummary, count },
  };
};

// Exercise the same public answer projection as the channel, with reduced product and market fixtures.
const publicPage = Schema.decodeUnknownSync(
  Schema.Struct({
    ...StorefrontRecordsAnswerSchema.fields,
    market: Schema.JsonObject,
    products: Schema.Array(Schema.JsonObject),
  }),
);

const merchandiseRecords = (catalog: CatalogRead) => {
  catalogReads.push(catalog);
  const selected = catalog.marketId === skMarket.marketId ? skMarket : market;
  if (catalog.mode === "categories") {
    return {
      categories: catalog.includeCategories === true ? categories : [],
      feedAccess: catalog.feed === "google.xml" ? locked : "public",
      market: selected,
      products: [],
    };
  }
  if (catalog.fields === "full") {
    beforeRead();
    // The owner answers two products per page here; a real page is cut by the variant budget instead.
    const all = pageProducts ?? [
      {
        ...grouped,
        variantRecords: [
          ...variantRecords,
          { ...variantRecords[0], active: false, id: "removed" },
          { ...variantRecords[0], id: "hidden", published: false },
        ],
      },
      standalone,
      ...Array.from({ length: extraGroups }, (_, index) => extraProduct(index)),
    ];
    const offset = catalog.offset ?? 0;
    const products = all.slice(offset, offset + pageLimit(offset));
    const next = offset + products.length;
    const page = {
      market: pageMarket ?? selected,
      orders: [],
      page: 1,
      pageSize: products.length,
      products,
      revision: 1,
      total: all.length,
    };
    return publicPage(next < all.length ? { ...page, productsNextOffset: next } : page);
  }
  const extra = Array.from({ length: extraGroups }, (_, index) => ({
    ...grouped,
    id: `p-extra-${index}`,
    slug: `extra-${index}`,
  }));
  return {
    market,
    page: 1,
    pageSize: 250,
    products:
      catalog.offset === undefined
        ? [grouped, standalone, ...extra]
        : (pageProducts ?? []).slice(catalog.offset, catalog.offset + (catalog.pageSize ?? 1)),
    revision: 1,
    total: 2 + extraGroups,
  };
};

beforeEach(async () => {
  rstest.resetModules();
  Reflect.deleteProperty(globalThis, Symbol.for("ontos.akros-storefront.market-feeds"));
  Reflect.deleteProperty(globalThis, Symbol.for("ontos.akros-storefront.feed-settings"));
  catalogReads = [];
  pageMarket = null;
  pageProducts = null;
  beforeRead = constVoid;
  pageLimit = () => 2;
  // The warm-up has filled the search memory.
  globalThis.ontosSearchAnswered = true;
  locked = "public";
  saved.clear();
  settingsOutage = null;
  runs = [];
  recordStatus = 200;
  extraGroups = 0;
  reading = 0;
  mostReading = 0;
  const owners = ownerDouble(async (owner) => {
    if (owner.owner === "commerce-market-catalog") {
      return Response.json(marketCatalog());
    }
    if (isFeedsRead(owner.query)) {
      if (settingsOutage !== null) {
        return await settingsOutage();
      }
      return Response.json({
        market,
        orders: [],
        products: [],
        revision: 1,
        storefrontFeeds: effectiveFeeds(),
      });
    }
    reading += 1;
    mostReading = Math.max(mostReading, reading);
    try {
      await delay(5);
      return Response.json(
        merchandiseRecords(parseCatalogRead(owner.query).view.storefrontCatalog),
      );
    } finally {
      reading -= 1;
    }
  });
  const page = publishedArticle({ kind: "PAGE", useKey: "page-o-nas" });
  const article = publishedArticle({
    contentId: "77777777-7777-4777-8777-777777777777",
    useKey: "blog-venkovni-srouby",
  });
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === `${STOREFRONT_API_PREFIX}/contents`) {
      return Response.json({
        changePosition: 42,
        complete: true,
        entries: [page, article].map(({ contentId, useKey }) =>
          publishedEntry(useKey, "cs", contentId),
        ),
      });
    }
    if (pathname === `${STOREFRONT_API_PREFIX}/contents/${page.useKey}`) {
      return Response.json(page);
    }
    if (pathname === `${STOREFRONT_API_PREFIX}/contents/${article.useKey}`) {
      return Response.json(article);
    }
    if (pathname === `${STOREFRONT_API_PREFIX}/merchandise/feed-runs`) {
      expect(request.headers.get("idempotency-key")).toBeTruthy();
      runs.push(Schema.decodeUnknownSync(StorefrontFeedRunRequestSchema)(await request.json()));
      return Response.json({ recorded: true }, { status: recordStatus });
    }
    return await owners(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
});

afterEach(async () => {
  Reflect.deleteProperty(globalThis, "ontosSearchAnswered");
  try {
    await network.idle();
  } finally {
    await network.close();
    rstest.unstubAllEnvs();
  }
});

const get = async (
  locale: string,
  feed: string,
  headers: Record<string, string> = {},
  search = "",
) => {
  const route = await import("@/app/api/feeds/[market]/[feed]/route");
  return await route.GET(
    new Request(`https://shop.test/api/feeds/${locale}/${feed}${search}`, { headers }),
    { params: Promise.resolve({ feed, market: locale }) },
  );
};

const readOffers = async (locale: string, feed: string) => {
  const response = await get(locale, feed);
  expect(response.status).toBe(200);
  return records(await response.text(), feed === "google.xml" ? "item" : "SHOPITEM");
};

const readXml = async (feed: FeedName) => {
  const response = await get("cs", feed);
  expect(response.status).toBe(200);
  return await response.text();
};
const readAll = async () => ({
  "google.xml": await readXml("google.xml"),
  "heureka.xml": await readXml("heureka.xml"),
  "zbozi.xml": await readXml("zbozi.xml"),
});
const runsOf = (feed: FeedName) => runs.filter((run) => run.feed === feed);

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

describe("feed route", () => {
  it("checks locks and rotations before a cached body or conditional response", async () => {
    const google = "google.xml";
    const first = await get("cs", google);
    expect(first.status).toBe(200);
    await first.text();
    const cached = await get("cs", google);
    const headers = { "if-none-match": cached.headers.get("etag") ?? "" };
    locked = digest("first");
    const denied = await get("cs", google, headers);
    expect(denied.status).toBe(404);
    const other = await get("cs", "heureka.xml");
    expect(other.status).toBe(200);
    const authorized = await get("cs", google, {}, "?token=first");
    expect(authorized.status).toBe(200);
    locked = digest("second");
    const revoked = await get("cs", google, headers, "?token=first");
    expect(revoked.status).toBe(404);
    const renewed = await get("cs", google, {}, "?token=second");
    expect(renewed.status).toBe(200);
    locked = "malformed";
    const malformed = await get("cs", google);
    expect(malformed.status).toBe(404);
    locked = "public";
    const published = await get("cs", google);
    expect(published.status).toBe(200);
  });
  it("serves the Czech Heureka feed of every sellable offer and then serves it from memory", async () => {
    const first = await get("cs", "heureka.xml");
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    const streamed = await first.text();
    const offers = ["v1", "v3", standalone.id].toSorted();
    const items = records(streamed, "SHOPITEM");
    expect(items.map((item) => item.ITEM_ID).toSorted()).toEqual(offers);
    expect(items.find((item) => item.ITEM_ID === "v1")).toMatchObject({
      IMGURL: "https://akros.cz/akros/products/product-02.jpg",
      PRICE_VAT: "1.21",
      URL: "https://akros.cz/cs/produkt/sroub-din-933-a2?variantDetail=v1",
    });
    const washer = items.find((item) => item.ITEM_ID === "p2");
    expect(washer).toMatchObject({
      PRICE_VAT: "12.10",
      URL: "https://akros.cz/cs/produkt/podlozka-m8",
    });
    expect(washer).not.toHaveProperty("IMGURL");
    const reads = catalogReads.filter((read) => read.feed === undefined).length;

    const cached = await get("cs", "heureka.xml", { "accept-encoding": "gzip, br" });
    expect(cached.headers.get("content-encoding")).toBeNull();
    expect(cached.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(cached.headers.get("cache-control")).toBe("private, no-store");
    const etag = cached.headers.get("etag") ?? "";
    expect(etag).not.toBe("");
    expect(records(await cached.text(), "SHOPITEM")).toEqual(items);

    const google = await get("cs", "google.xml");
    const googleXml = await google.text();
    const googleItems = records(googleXml, "item");
    expect(googleItems.map((item) => item["G:ID"]).toSorted()).toEqual(offers);
    expect(googleItems.find((item) => item["G:ID"] === "v1")?.["G:PRICE"]).toBe("1.21 CZK");

    const unchanged = await get("cs", "heureka.xml", { "if-none-match": etag });
    expect(unchanged.status).toBe(304);
    // Every feed of the market came from the one walk.
    expect(catalogReads.filter((read) => read.feed === undefined)).toHaveLength(reads);
  });

  it.each(["google.xml", "heureka.xml", "zbozi.xml"])(
    "exports the anonymous minimum purchase and direct selection in %s",
    async (feed) => {
      const { inChannel } = await import("@/ontos/channel");
      const google = feed === "google.xml";
      const response = await inChannel("B2B", () =>
        get("cs", feed, { cookie: "session=synthetic", "ontos-channel": "B2B" }),
      );
      const rows = records(await response.text(), google ? "item" : "SHOPITEM");
      const id = google ? "G:ID" : "ITEM_ID";
      expect(rows.map((row) => row[id]).toSorted()).toEqual(["p2", "v1", "v3"]);
      const item = rows.find((row) => row[id] === "v3");
      expect(item?.[google ? "G:LINK" : "URL"]).toBe(
        "https://akros.cz/cs/produkt/sroub-din-933-a2?variantDetail=v3",
      );
      expect(item?.[google ? "G:PRICE" : "PRICE_VAT"]).toBe(google ? "1.00 CZK" : "100.00");
      const delivery = feed === "heureka.xml" ? "" : "-1";
      expect(item?.[google ? "G:AVAILABILITY" : "DELIVERY_DATE"]).toBe(
        google ? "backorder" : delivery,
      );
      const description = item?.[google ? "G:DESCRIPTION" : "DESCRIPTION"];
      expect(description).toContain("933A2M10");
      expect(description).toContain("1.00 CZK/ks");
      expect(description).toContain("Minimální odběr: 100 ks");
      expect(description).toContain("Na objednání");
      expect(description).toContain("Nerezový & odolný");
      expect(catalogReads.filter((read) => read.fields === "full")).toEqual([
        expect.objectContaining({ marketId, storefrontAppId: "akros-storefront" }),
      ]);
      for (const request of network.requests.filter(isRouteRequest)) {
        expect(request.headers.get("ontos-channel")).toBe("B2C");
        expect(request.headers.has("ontos-customer-session")).toBe(false);
        expect(request.headers.has("cookie")).toBe(false);
      }
    },
  );

  it("charges VAT once on the tier reached by the first whole lot", async () => {
    const lot = {
      ...variantRecords[0],
      active: true,
      attributes: "",
      grossPriceMinor: 24,
      minimumQuantity: 95,
      priceHistory: [],
      priceMinor: 30,
      priceTiers: [
        { minimumQuantity: 100, priceExcludingVatMinor: 20, priceMinor: 24 },
        { minimumQuantity: 200, priceExcludingVatMinor: 15, priceMinor: 18 },
      ],
      sourceOrderMultiple: 10,
      stockOnHand: 99,
    };
    const timestamp = new Date().toISOString();
    pageProducts = [
      {
        ...grouped,
        category: "Šrouby",
        createdAt: timestamp,
        currentPriceMinor: 30,
        grossPriceMinor: 24,
        lowStock: false,
        lowStockThreshold: 0,
        priceHistory: [],
        stockOnHand: 99,
        stockValueMinor: 0,
        unit: "ks",
        updatedAt: timestamp,
        variantRecords: [lot],
        variantSummary: {
          count: 1,
          firstOrderableQuantity: 100,
          minGrossPriceMinor: 24,
          stockOnHand: 99,
          units: ["ks"],
        },
        vatRate: 21,
      },
    ];
    Schema.decodeUnknownSync(StorefrontRecordsAnswerSchema)({
      market,
      orders: [],
      products: pageProducts,
      revision: 1,
    });
    const google = await readOffers("cs", "google.xml");
    expect(google).toMatchObject([
      {
        "G:AVAILABILITY": "backorder",
        "G:DESCRIPTION": expect.stringContaining(
          "0.24 CZK/ks. Minimální odběr: 100 ks. Na objednání",
        ),
        "G:MINIMUM_ORDER_VALUE": "CZ24.20 CZK",
        "G:PRICE": "0.24 CZK",
      },
    ]);
    const heureka = await readOffers("cs", "heureka.xml");
    const zbozi = await readOffers("cs", "zbozi.xml");
    expect(heureka).toMatchObject([{ DELIVERY_DATE: "", PRICE_VAT: "24.20" }]);
    expect(zbozi).toMatchObject([{ DELIVERY_DATE: "-1", PRICE_VAT: "24.20" }]);
  });

  it.each([
    ["sold singly", { unit: "ks" }, {}],
    [
      "sold from 10 pieces",
      { minimumQuantity: 10, unit: "ks" },
      { "G:MINIMUM_ORDER_VALUE": "CZ12.10 CZK" },
    ],
    [
      "sold by the metre",
      { unit: "m" },
      { "G:UNIT_PRICING_BASE_MEASURE": "1m", "G:UNIT_PRICING_MEASURE": "1m" },
    ],
  ])("gives Google the unit price of the product page for a product %s", async (_, sale, extra) => {
    // 1.00 CZK without VAT is 1.21 CZK with it.
    const product = { ...standalone, ...sale, currentPriceMinor: 100, grossPriceMinor: 121 };
    pageProducts = [product];
    const [item] = await readOffers("cs", "google.xml");
    const [shown] = projectProducts({ market, products: [product], total: 1 }, "cs").products;
    const jsonLd = productStructuredOffers(shown);
    expect(jsonLd?.price).toBe("1.21");
    expect(item["G:PRICE"]).toBe(`${jsonLd?.price} ${jsonLd?.priceCurrency}`);
    expect(
      Object.fromEntries(
        Object.entries(item).filter(([name]) => /MINIMUM|UNIT_PRICING|MULTIPACK/u.test(name)),
      ),
    ).toEqual(extra);
  });

  it("does not publish another market's offers under the public market's URLs", async () => {
    pageMarket = { ...market, marketId: skMarket.marketId };
    const response = await get("cs", "google.xml");
    await expect(response.text()).rejects.toThrow("Feed page does not match the requested market");
  });

  it("keeps opaque IDs stable and prices and variant URLs separate in two live markets", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    const id = "symmy-a3f95890-e43c-4eb3-9580-121456789010 / +&š";
    const product = {
      ...grouped,
      localized: { sk: { name: "Skrutka", slug: "skrutka" } },
      variantRecords: [{ ...variantRecords[0], id }],
    };
    pageProducts = [product];
    const [cs] = await readOffers("cs", "google.xml");
    pageProducts = [
      {
        ...product,
        currency: "EUR",
        variantRecords: [{ ...variantRecords[0], grossPriceMinor: 5, id, priceMinor: 5 }],
      },
    ];
    const [sk] = await readOffers("sk", "google.xml");
    expect(sk["G:ID"]).toBe(cs["G:ID"]);
    expect(cs["G:PRICE"]).toBe("1.21 CZK");
    expect(sk["G:PRICE"]).toBe("0.05 EUR");
    expect(new URL(cs["G:LINK"]).pathname).toBe("/cs/produkt/sroub-din-933-a2");
    expect(new URL(sk["G:LINK"]).pathname).toBe("/sk/produkt/skrutka");
    expect(new URL(sk["G:LINK"]).searchParams.get("variantDetail")).toBe(id);
    const [czOffer] = await readOffers("cs", "heureka.xml");
    const [skOffer] = await readOffers("sk", "zbozi.xml");
    expect(czOffer).toMatchObject({ PRICE_VAT: "1.21", URL: cs["G:LINK"] });
    expect(skOffer).toMatchObject({ PRICE_VAT: "0.05", URL: sk["G:LINK"] });
    expect(czOffer.ITEM_ID).toBe(skOffer.ITEM_ID);
  });

  it("revalidates a daily conditional fetch against the newly built public XML", async () => {
    rstest.useFakeTimers({ toFake: ["Date"] });
    try {
      await readOffers("cs", "google.xml");
      const first = await get("cs", "google.xml");
      const etag = first.headers.get("etag");
      await first.text();
      expect(etag).toBeTruthy();
      pageProducts = [
        {
          ...grouped,
          variantRecords: [
            {
              ...variantRecords[0],
              availability: "OUT_OF_STOCK",
              description: "Žárově zinkovaný & pevný",
              grossPriceMinor: 200,
              priceMinor: 200,
              stockOnHand: 0,
            },
          ],
        },
      ];
      rstest.setSystemTime(Date.now() + 24 * 60 * 60_000);
      const next = await get("cs", "google.xml", { "if-none-match": etag ?? "" });
      expect(next.status).toBe(200);
      expect(next.headers.get("etag")).not.toBe(etag);
      expect(records(await next.text(), "item")).toMatchObject([
        {
          "G:AVAILABILITY": "backorder",
          "G:DESCRIPTION": expect.stringContaining("Žárově zinkovaný & pevný"),
          "G:ID": "v1",
          "G:PRICE": "2.00 CZK",
        },
      ]);
      const heureka = await readOffers("cs", "heureka.xml");
      const zbozi = await readOffers("cs", "zbozi.xml");
      expect(heureka).toMatchObject([{ DELIVERY_DATE: "", ITEM_ID: "v1", PRICE_VAT: "2.00" }]);
      expect(zbozi).toMatchObject([{ DELIVERY_DATE: "-1", ITEM_ID: "v1", PRICE_VAT: "2.00" }]);
    } finally {
      rstest.useRealTimers();
    }
  });

  it("walks the catalogue page by page, reading on from each next offset, and lists every offer once", async () => {
    extraGroups = 7;
    const response = await get("cs", "heureka.xml");
    const xml = await response.text();
    const ids = records(xml, "SHOPITEM").map((item) => item.ITEM_ID);
    const extraIds = Array.from({ length: extraGroups }, (_, index) => extraProduct(index)).flatMap(
      (product) => product.variantRecords.map((record) => record.id),
    );
    expect(ids.toSorted()).toEqual(["v1", "v3", standalone.id, ...extraIds].toSorted());
    // One owner read at a time for a walk: the next offset is known only from the page before.
    expect(mostReading).toBe(1);
    // Two products a page here, the first of them read before: nine products take eight reads for all three feeds.
    await readOffers("cs", "google.xml");
    await readOffers("cs", "zbozi.xml");
    const offsets = catalogReads.flatMap((read) => (read.fields === "full" ? [read.offset] : []));
    expect(offsets).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("writes few variants in one go, however large the products are, and each offer once", async () => {
    const products = [large(0, 350), large(1, 40), standalone, large(2, 260)];
    pageProducts = products;
    pageLimit = () => products.length;
    const [{ walkCatalog, WRITE_VARIANTS }, { inChannel }] = await Promise.all([
      import("@/feeds/catalog-walk"),
      import("@/ontos/channel"),
    ]);
    const written: string[][] = [];
    const totals = await inChannel(
      "B2C",
      async () =>
        await walkCatalog(
          { currency: "CZK", locale: "cs", marketId: market.marketId },
          (offers) => {
            written.push(offers.map(({ productId, variantId }) => variantId ?? productId));
          },
        ),
    );
    expect(Math.max(...written.map((ids) => ids.length))).toBeLessThanOrEqual(WRITE_VARIANTS);
    expect(written.flat()).toHaveLength(651);
    expect(new Set(written.flat()).size).toBe(651);
    expect(totals).toEqual({ items: 651, products: 4, variants: 650 });
  });

  it("writes every offer once when a product leaves the catalogue during the walk", async () => {
    const products = Array.from({ length: 6 }, (_, index) => extraProduct(index));
    pageProducts = products;
    // The first product goes after the second page: the third would start one product too far.
    beforeRead = () => {
      if (catalogReads.filter((read) => read.fields === "full").length === 2) {
        pageProducts = products.slice(1);
      }
    };
    const offers = await readOffers("cs", "heureka.xml");
    expect(offers.map((item) => item.ITEM_ID).toSorted()).toEqual(
      products.flatMap(({ variantRecords: rows }) => rows.map(({ id }) => id)).toSorted(),
    );
  });

  it("goes on when a product is too large to share a page", async () => {
    const products = Array.from({ length: 6 }, (_, index) => extraProduct(index));
    pageProducts = products;
    // Neither of the products at 2 and 3 fits behind another one.
    pageLimit = (offset) => (offset === 1 || offset === 2 ? 1 : 2);
    const offers = await readOffers("cs", "heureka.xml");
    expect(offers.map((item) => item.ITEM_ID).toSorted()).toEqual(
      products.flatMap(({ variantRecords: rows }) => rows.map(({ id }) => id)).toSorted(),
    );
  });

  it("waits for the search memory after a start and walks once for everyone who asked", async () => {
    Reflect.deleteProperty(globalThis, "ontosSearchAnswered");
    const { refreshAkrosFeeds } = await import("@/feeds/public-feeds");
    const early = ["google.xml", "heureka.xml", "zbozi.xml"].map(
      async (feed) => await readOffers("cs", feed),
    );
    await refreshAkrosFeeds();
    await delay(700);
    expect(catalogReads.filter((read) => read.fields === "full")).toEqual([]);
    globalThis.ontosSearchAnswered = true;
    for (const offers of await Promise.all(early)) {
      expect(offers).toHaveLength(3);
    }
    expect(catalogReads.filter((read) => read.fields === "full")).toHaveLength(1);
  });

  it("breaks the feed off instead of ending it when the catalogue keeps moving", async () => {
    let index = 0;
    beforeRead = () => {
      pageProducts = Array.from({ length: 6 }, () => {
        index += 1;
        return extraProduct(index);
      });
    };
    const response = await get("cs", "heureka.xml");
    await expect(response.text()).rejects.toThrow("The catalogue kept moving");
  });

  it("is built by the warm-up before the first crawler asks", async () => {
    const { refreshAkrosFeeds } = await import("@/feeds/public-feeds");
    await refreshAkrosFeeds();
    await rstest.waitFor(async () => {
      const response = await get("cs", "google.xml");
      await response.body?.cancel();
      expect(response.headers.get("etag")).toBeTruthy();
    });
    expect(catalogReads.filter((read) => read.fields === "full")).toHaveLength(1);
  });

  it("serves byte for byte what it served before the feeds had settings", async () => {
    // SHA-256 of the three documents of this catalogue from the generator before #2530.
    const before = {
      "google.xml": "18daef5ee2a326ce66bf75b41c2794ffdafaeca18eab8d80eb7eaedf7125bc36",
      "heureka.xml": "a3785613928fb532dbd2d0a79adbd407435120e41e6ad97a35bb48a425a4a970",
      "zbozi.xml": "fa2a77061e92af2107e5ba6d46a6b8331424bd94f6ff59744e23c76c646cc10f",
    };
    for (const feed of FEED_NAMES) {
      // oxlint-disable-next-line no-await-in-loop -- one document after the other
      const xml = await readXml(feed);
      // Since then only the price of a minimum quantity moved in Google's: from the price to the minimum order value.
      const then = xml.replace(
        /<g:price>1\.00 CZK<\/g:price><g:minimum_order_value><g:country>CZ<\/g:country>(?<price><g:price>100\.00 CZK<\/g:price>)<\/g:minimum_order_value>/u,
        "$<price>",
      );
      expect(digest(then), feed).toBe(before[feed]);
    }
  });

  it("names a file to save only for a request that asks for a download", async () => {
    await readXml("heureka.xml");
    await rstest.waitFor(async () => {
      const built = await get("cs", "heureka.xml");
      await built.body?.cancel();
      expect(built.headers.get("etag")).toBeTruthy();
    });
    const plain = await get("cs", "heureka.xml");
    const download = await get("cs", "heureka.xml", {}, "?download=1");
    expect(Object.fromEntries(download.headers)).toEqual({
      ...Object.fromEntries(plain.headers),
      "content-disposition": 'attachment; filename="heureka.xml"',
    });
    expect([...plain.headers.keys()].toSorted()).toEqual([
      "cache-control",
      "content-type",
      "etag",
      "last-modified",
      "vary",
    ]);
    expect(await download.text()).toBe(await plain.text());
  });

  it("answers 404 for a market or a feed that does not exist", async () => {
    const unknownMarket = await get("de", "heureka.xml");
    const unknownFeed = await get("cs", "unknown.xml");
    expect(unknownMarket.status).toBe(404);
    expect(unknownFeed.status).toBe(404);
  });
});

/** The channel category of each offer: Google's own field, or the only one the other two have. */
const channelCategories = async (feed: FeedName) => {
  const [id, category] =
    feed === "google.xml" ? ["G:ID", "G:GOOGLE_PRODUCT_CATEGORY"] : ["ITEM_ID", "CATEGORYTEXT"];
  const offers = await readOffers("cs", feed);
  return Object.fromEntries(offers.map((row) => [row[id], row[category]]));
};

describe("feed settings", () => {
  it.each(FEED_NAMES)("leaves an excluded item out of %s alone", async (feed) => {
    save(feed, { excludedItems: [{ productId: "p1", variantId: "v1" }, { productId: "p2" }] });
    const xml = await readAll();
    for (const name of FEED_NAMES) {
      expect(xml[name].includes("variantDetail=v1"), name).toBe(name !== feed);
      expect(xml[name].includes("podlozka-m8"), name).toBe(name !== feed);
      expect(xml[name], name).toContain("variantDetail=v3");
    }
    await rstest.waitFor(() => {
      expect(runsOf(feed)[0]?.run.counts).toMatchObject({ excluded: 2, offers: 1 });
    });
  });

  it.each(FEED_NAMES)("links %s alone to its own source domain", async (feed) => {
    const environment = "https://akros-stage.test";
    save(feed, { sourceDomain: "environment", sourceOrigin: environment });
    const xml = await readAll();
    for (const name of FEED_NAMES) {
      expect(xml[name].includes("https://akros.cz"), name).toBe(name !== feed);
      expect(xml[name].includes(`${environment}/cs/produkt/podlozka-m8`), name).toBe(name === feed);
      expect(xml[name].includes(`${environment}/akros/products/`), name).toBe(name === feed);
    }
  });

  it("links to the configured shop, whatever host a request names", async () => {
    const forged = { host: "evil.test", "x-forwarded-proto": "https" };
    save("google.xml", { sourceDomain: "environment", sourceOrigin: "https://akros-stage.test" });
    const response = await get("cs", "google.xml", forged);
    const xml = await response.text();
    expect(xml).toContain("https://akros-stage.test/cs/produkt/podlozka-m8");
    expect(xml).not.toContain("evil.test");
  });

  it("links to the public shop instead of an environment whose origin is not configured and says so in the run", async () => {
    save("google.xml", { sourceDomain: "environment" });
    const response = await get("cs", "google.xml", { host: "evil.test" });
    const xml = await response.text();
    expect(xml).toContain("https://akros.cz/cs/produkt/podlozka-m8");
    expect(xml).not.toContain("evil.test");
    await readAll();
    await rstest.waitFor(() => {
      expect(runs).toHaveLength(3);
    });
    expect(runsOf("google.xml")[0]?.run).toMatchObject({
      notes: ["SOURCE_DOMAIN_NOT_APPROVED"],
      result: "SUCCEEDED",
    });
    expect(runsOf("google.xml")[0]?.run.failure).toBeUndefined();
    expect(runsOf("heureka.xml")[0]?.run.notes).toBeUndefined();
  });

  it("serves by the defaults when the settings were never read", async () => {
    settingsOutage = async () => Response.json({}, { status: 500 });
    const xml = await readAll();
    for (const name of FEED_NAMES) {
      expect(xml[name], name).toContain("https://akros.cz/cs/produkt/podlozka-m8");
    }
  });

  it.each(["refused", "unanswered"])(
    "serves the kept copy and rebuilds by the last good settings when their read is %s",
    async (outage) => {
      rstest.useFakeTimers({ toFake: ["Date"] });
      const release: PromiseWithResolvers<void> = Promise.withResolvers();
      try {
        saved.set("google.xml", { excludedItems: [{ productId: "p2" }] });
        saved.set("heureka.xml", { active: false });
        await readXml("google.xml");
        const before = await get("cs", "google.xml");
        const etag = before.headers.get("etag");
        await before.text();
        expect(etag).toBeTruthy();
        settingsOutage = async () => {
          if (outage === "unanswered") {
            await release.promise;
          }
          return Response.json({}, { status: 500 });
        };
        const kept = await get("cs", "google.xml");
        expect(kept.headers.get("etag")).toBe(etag);
        await kept.text();
        const off = await get("cs", "heureka.xml");
        expect(off.status).toBe(404);
        rstest.setSystemTime(Date.now() + 24 * 60 * 60_000);
        const rebuilt = await readXml("google.xml");
        expect(rebuilt).toContain("variantDetail=v1");
        expect(rebuilt).not.toContain("podlozka-m8");
      } finally {
        release.resolve();
        rstest.useRealTimers();
      }
    },
    15_000,
  );

  it.each(FEED_NAMES)(
    "keeps the others by their settings when those of %s are malformed",
    async (feed) => {
      for (const name of FEED_NAMES) {
        saved.set(name, { excludedItems: [{ productId: "p2" }] });
      }
      // Below the shortest interval.
      saved.set(feed, { excludedItems: [{ productId: "p2" }], refreshMinutes: 1 });
      const xml = await readAll();
      for (const name of FEED_NAMES) {
        expect(xml[name], name).toContain("variantDetail=v1");
        expect(xml[name].includes("podlozka-m8"), name).toBe(name === feed);
      }
      await rstest.waitFor(() => {
        expect(runs).toHaveLength(3);
      });
      for (const { feed: name, run } of runs) {
        expect(run.result).toBe("SUCCEEDED");
        expect(run.failure, name).toBeUndefined();
        expect(run.notes, name).toEqual(name === feed ? ["SETTINGS_NOT_VALID"] : undefined);
      }
    },
  );

  it.each(FEED_NAMES)("maps a category and those below it in %s alone", async (feed) => {
    const google = feed === "google.xml";
    const unmapped = {
      "google.xml": await channelCategories("google.xml"),
      "heureka.xml": await channelCategories("heureka.xml"),
      "zbozi.xml": await channelCategories("zbozi.xml"),
    };
    expect(unmapped[feed].v1).toBe(google ? undefined : "Šrouby | Šrouby DIN 933");
    const top = { categoryId: "c1", channelCategory: "Dílna | Spojovací materiál" };
    save(feed, { categoryMapping: [top] });
    // The saved mapping makes this feed due at the next look; the kept copy is served until it is built.
    await get("cs", feed);
    await rstest.waitFor(async () => {
      expect(await channelCategories(feed)).toMatchObject({
        p2: top.channelCategory,
        v1: top.channelCategory,
      });
    });
    for (const name of FEED_NAMES.filter((other) => other !== feed)) {
      // oxlint-disable-next-line no-await-in-loop -- one document after the other
      expect(await channelCategories(name), name).toEqual(unmapped[name]);
    }
    save(feed, { categoryMapping: [top, { categoryId: "c2", channelCategory: "632" }] });
    await get("cs", feed);
    await rstest.waitFor(async () => {
      expect(await channelCategories(feed)).toMatchObject({ p2: top.channelCategory, v1: "632" });
    });
  });

  it.each(FEED_NAMES)(
    "answers 404 for a switched-off %s and builds only the others",
    async (feed) => {
      save(feed, { active: false });
      const others = FEED_NAMES.filter((name) => name !== feed);
      const off = await get("cs", feed);
      expect(off.status).toBe(404);
      for (const name of others) {
        // oxlint-disable-next-line no-await-in-loop -- one document after the other
        expect(await readXml(name), name).toContain("variantDetail=v1");
      }
      await rstest.waitFor(() => {
        expect(runs.map((run) => run.feed).toSorted()).toEqual(others.toSorted());
      });
      saved.clear();
      expect(await readXml(feed)).toContain("variantDetail=v1");
    },
  );

  it("builds a requested feed at the next check, and only that one", async () => {
    const { refreshAkrosFeeds } = await import("@/feeds/public-feeds");
    await readAll();
    await rstest.waitFor(() => {
      expect(runs).toHaveLength(3);
    });
    await refreshAkrosFeeds();
    save("heureka.xml", { runRequestedAt: new Date(Date.now() + 1).toISOString() });
    await delay(5);
    await refreshAkrosFeeds();
    await rstest.waitFor(() => {
      expect(runsOf("heureka.xml")).toHaveLength(2);
    });
    // The request is answered: another check starts nothing.
    await refreshAkrosFeeds();
    await delay(50);
    expect(runs).toHaveLength(4);
  });

  it("records every run with its counts and the offers it could not carry", async () => {
    await readAll();
    await rstest.waitFor(() => {
      expect(runs.map((run) => run.feed).toSorted()).toEqual(FEED_NAMES.toSorted());
    });
    for (const { marketId: recordedMarket, run } of runs) {
      expect(recordedMarket).toBe(marketId);
      expect(run).toMatchObject({
        counts: { excluded: 0, offers: 3, problems: 2, products: 2 },
        problems: [
          {
            name: "Šroub DIN 933 A2 M8 x 20",
            productId: "p1",
            reason: "NO_PUBLIC_PRICE",
            sku: "933A2M8",
            variantId: "v2",
          },
          { name: standalone.name, productId: "p2", reason: "NO_IMAGE", sku: "PODL8" },
        ],
        result: "SUCCEEDED",
      });
    }
  });

  it("records a failed run with its reason", async () => {
    pageMarket = { ...market, marketId: skMarket.marketId };
    const response = await get("cs", "google.xml");
    await expect(response.text()).rejects.toThrow("Feed page does not match the requested market");
    await rstest.waitFor(() => {
      expect(runsOf("google.xml")[0]?.run).toMatchObject({
        failure: "Feed page does not match the requested market",
        result: "FAILED",
      });
    });
  });

  it("serves the feeds although their runs cannot be recorded", async () => {
    recordStatus = 503;
    await readAll();
    await rstest.waitFor(() => {
      expect(runs).toHaveLength(3);
    });
    const kept = await get("cs", "google.xml");
    expect(kept.headers.get("etag")).toBeTruthy();
    expect(await kept.text()).toContain("variantDetail=v1");
  });
});

const readSitemap = async (host = "shop.test") => {
  const { nextRequest } = await import("../support/next-request");
  const request = nextRequest(`https://${host}/sitemap.xml`, {
    headers: { host, "x-forwarded-proto": "https" },
  });
  const { default: sitemap } = await import("@/app/sitemap");
  try {
    return await request.run(async () => await sitemap());
  } finally {
    await request.close();
  }
};

describe("sitemap", () => {
  it("lists the Czech homepage, published pages, the blog, categories and products", async () => {
    const entries = await readSitemap();
    expect(entries.map((entry) => entry.url).toSorted()).toEqual([
      "https://shop.test/cs",
      "https://shop.test/cs/blog",
      "https://shop.test/cs/blog/venkovni-srouby",
      "https://shop.test/cs/kategorie/din-933",
      "https://shop.test/cs/kategorie/srouby",
      "https://shop.test/cs/o-nas",
      "https://shop.test/cs/produkt/podlozka-m8",
      "https://shop.test/cs/produkt/sroub-din-933-a2",
    ]);
    expect(entries.every((entry) => entry.alternates === undefined)).toBe(true);
    // The tree and the listing cards only: no product is read with its variant records.
    expect(catalogReads.filter((read) => read.fields === "full")).toEqual([]);
  });

  it("lists an indexed shop at its public origin", async () => {
    rstest.stubEnv("STOREFRONT_INDEXING_ENABLED", "true");
    const entries = await readSitemap("www.akros.cz");
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every(({ url }) => url.startsWith("https://akros.cz/cs"))).toBe(true);
    const stage = await readSitemap();
    expect(stage.length).toBeGreaterThan(0);
    expect(stage.every(({ url }) => url.startsWith("https://shop.test/cs"))).toBe(true);
  });

  it("names a ŠroubShop page in each of its live markets", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    const entries = await readSitemap();
    const languages = {
      cs: "https://shop.test/cs/kategorie/srouby",
      sk: "https://shop.test/sk/kategoria/srouby",
    };
    for (const url of Object.values(languages)) {
      expect(entries.find((entry) => entry.url === url)?.alternates).toEqual({ languages });
    }
  });
});
