import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { StorefrontRecordsAnswerSchema } from "@app/merchandise-storefront-contracts/storefront-records";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import type { FeedItem } from "@/feeds/catalog-walk";
import type { FeedContext } from "@/feeds/feed-format";
import { googleItem } from "@/feeds/google";
import { heurekaItem } from "@/feeds/heureka";
import { zboziItem } from "@/feeds/zbozi";
import { xmlText } from "@/feeds/feed-format";
import { publishedArticle, publishedEntry } from "../support/content-fixture";
import { STOREFRONT_API_PREFIX } from "../support/storefront-api";
import { serveHttp } from "../support/http";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";

const context: FeedContext = {
  brandName: "AKROS",
  channelDescription: "Spojovací materiál",
  currency: "EUR",
  locale: "sk",
  origin: "https://shop.test",
};
const variant: FeedItem = {
  brand: "Würth & syn",
  categoryTrail: ["Šrouby", "Šrouby DIN 933"],
  currency: "EUR",
  description: "Nerezový šroub A2",
  groupId: "p1",
  id: "item-7904",
  imageSrc: "/obrazky/p1/0f9d2c1e-1111-4111-8111-111111111111",
  inStock: true,
  path: "/produkt/sroub-din-933-a2?variantDetail=item-7904",
  priceMinor: 12_345,
  productName: "Šroub DIN 933 A2",
  sku: "933A2M6",
  stockCount: 20,
  title: "Šroub DIN 933 A2 M6 x 20",
};

describe("feed serializers", () => {
  it.each([
    ["JPY", "12345"],
    ["USD", "123.45"],
    ["KWD", "12.345"],
  ] as const)("writes Google prices in %s minor units", (currency, price) => {
    expect(googleItem({ ...variant, currency }, { ...context, currency })).toContain(
      `<g:price>${price} ${currency}</g:price>`,
    );
  });

  it("escapes XML text and drops characters XML cannot carry", () => {
    expect(xmlText(`a<b>&"c'\u0001d`)).toBe("a&lt;b&gt;&amp;&quot;c&apos;d");
  });

  it("writes a Heureka SHOPITEM with the gross price, the market URL and the group", () => {
    const item = heurekaItem(variant, context);
    for (const field of [
      "<ITEM_ID>item-7904</ITEM_ID>",
      "<PRODUCTNAME>Šroub DIN 933 A2 M6 x 20</PRODUCTNAME>",
      "<PRODUCT>Šroub DIN 933 A2 M6 x 20</PRODUCT>",
      "<DESCRIPTION>Nerezový šroub A2</DESCRIPTION>",
      "<URL>https://shop.test/sk/produkt/sroub-din-933-a2?variantDetail=item-7904</URL>",
      "<IMGURL>https://shop.test/obrazky/p1/0f9d2c1e-1111-4111-8111-111111111111</IMGURL>",
      "<PRICE_VAT>123.45</PRICE_VAT>",
      "<MANUFACTURER>Würth &amp; syn</MANUFACTURER>",
      "<CATEGORYTEXT>Šrouby | Šrouby DIN 933</CATEGORYTEXT>",
      "<DELIVERY_DATE>0</DELIVERY_DATE>",
      "<ITEMGROUP_ID>p1</ITEMGROUP_ID>",
    ]) {
      expect(item).toContain(field);
    }
  });

  it("keeps long Symmy IDs distinct on Heureka without changing their links", () => {
    const prefix = "symmy-a3f95890-e43c-4eb3-9580-12145678901";
    const render = (id: string) =>
      heurekaItem(
        { ...variant, groupId: `${prefix}0`, id, path: `/produkt/sroub?variantDetail=${id}` },
        context,
      );
    const first = render(`${prefix}1`);
    expect(first).toMatch(/<ITEM_ID>[\w-]{1,36}<\/ITEM_ID>/u);
    expect(first).toMatch(/<ITEMGROUP_ID>[\w-]{1,36}<\/ITEMGROUP_ID>/u);
    expect(first).toContain(`?variantDetail=${prefix}1`);
    expect(first).toBe(render(`${prefix}1`));
    expect(first.split("</ITEM_ID>")[0]).not.toBe(render(`${prefix}2`).split("</ITEM_ID>")[0]);
  });

  it("leaves Heureka delivery empty when restocking time is unknown", () => {
    expect(heurekaItem({ ...variant, inStock: false }, context)).toContain(
      "<DELIVERY_DATE></DELIVERY_DATE>",
    );
  });

  it("writes Zboží.cz delivery as -1 when out of stock", () => {
    expect(zboziItem({ ...variant, inStock: false }, context)).toContain(
      "<DELIVERY_DATE>-1</DELIVERY_DATE>",
    );
  });

  it("limits the same catalogue copy independently for each engine", () => {
    const item = { ...variant, description: "č".repeat(5100) };
    expect(zboziItem(item, context)).toContain(`<DESCRIPTION>${"č".repeat(1024)}</DESCRIPTION>`);
    expect(googleItem(item, context)).toContain(
      `<g:description>${"č".repeat(5000)}</g:description>`,
    );
    expect(heurekaItem(item, context)).toContain(`<DESCRIPTION>${item.description}</DESCRIPTION>`);
  });

  it("writes a Google item with the market currency, availability and no identifiers", () => {
    const item = googleItem({ ...variant, inStock: false }, context);
    expect(item).toContain("<g:price>123.45 EUR</g:price>");
    expect(item).toContain("<g:availability>out_of_stock</g:availability>");
    expect(item).toContain("<g:identifier_exists>no</g:identifier_exists>");
    expect(item).toContain("<g:item_group_id>p1</g:item_group_id>");
    expect(item).toContain("<g:product_type>Šrouby &gt; Šrouby DIN 933</g:product_type>");
    expect(item).toContain(
      "<g:link>https://shop.test/sk/produkt/sroub-din-933-a2?variantDetail=item-7904</g:link>",
    );
  });
});

// Full path: the route resolves the market, walks the owner's catalogue and serves the built feed from memory.
const marketId = "71000000-0000-4000-8000-000000000025";
const legalEntityId = "71000000-0000-4000-8000-000000000024";
const market = { configured: true, currency: "CZK", marketCode: "CZ", marketId };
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
};
const variantRecords = [
  {
    availability: "IN_STOCK",
    grossPriceMinor: 121,
    id: "v1",
    name: "M6 x 20",
    priceMinor: 100,
    sku: "933A2M6",
    stockOnHand: 20,
  },
  // No price: stays out of every feed.
  { availability: "IN_STOCK", id: "v2", name: "M8 x 20", sku: "933A2M8", stockOnHand: 5 },
  {
    availability: "OUT_OF_STOCK",
    grossPriceMinor: 254,
    id: "v3",
    name: "M10 x 20",
    priceMinor: 210,
    sku: "933A2M10",
    stockOnHand: 0,
  },
];

const parseCatalogRead = Schema.decodeUnknownSync(
  Schema.Struct({
    view: Schema.Struct({
      storefrontCatalog: Schema.Struct({
        feed: Schema.optionalKey(Schema.String),
        fields: Schema.optionalKey(Schema.String),
        includeCategories: Schema.optionalKey(Schema.Boolean),
        mode: Schema.optionalKey(Schema.String),
        offset: Schema.optionalKey(Schema.Number),
        pageSize: Schema.optionalKey(Schema.Number),
        productIds: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    }),
  }),
);
type CatalogRead = ReturnType<typeof parseCatalogRead>["view"]["storefrontCatalog"];
let catalogReads: CatalogRead[];
let locked: string;
// Extra products with variants on the listing page, and how many owner product reads ran at once at most.
let extraGroups: number;
let reading: number;
let mostReading: number;
let network: Awaited<ReturnType<typeof serveHttp>>;

const marketCatalog = () => {
  const marketRef = { resourceId: marketId };
  const sellingLegalEntityRef = { resourceId: legalEntityId };
  const effectivePeriod = { startsAt: "2020-01-01T00:00:00Z" };
  return {
    associations: [
      {
        channel: "B2C",
        effectivePeriod,
        marketRef,
        sellingLegalEntityRef,
        storefrontRef: { appId: "akros-storefront", tenantId: "feed-test-tenant" },
      },
    ],
    markets: [
      {
        effectivePeriod,
        lifecycle: "ACTIVE",
        marketCode: "CZ",
        marketRef,
        sellingLegalEntityRef,
        supportedLocales: ["cs-CZ"],
      },
    ],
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
      priceMinor: 100,
      sku: `E${index}V${position}`,
      stockOnHand: 4,
    })),
    variantSummary: { ...grouped.variantSummary, count },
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
  if (catalog.mode === "categories") {
    return {
      categories: catalog.includeCategories === true ? categories : [],
      feedAccess: catalog.feed === "google.xml" ? locked : "public",
      market,
      products: [],
    };
  }
  if (catalog.fields === "full") {
    // The owner answers two products per page here; a real page is cut by the variant budget instead.
    const all = [
      { ...grouped, variantRecords },
      standalone,
      ...Array.from({ length: extraGroups }, (_, index) => extraProduct(index)),
    ];
    const offset = catalog.offset ?? 0;
    const products = all.slice(offset, offset + 2);
    const next = offset + products.length;
    const page = {
      market,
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
    products: [grouped, standalone, ...extra],
    revision: 1,
    total: 2 + extraGroups,
  };
};

beforeEach(async () => {
  rstest.resetModules();
  catalogReads = [];
  locked = "public";
  extraGroups = 0;
  reading = 0;
  mostReading = 0;
  const owners = ownerDouble(async (owner) => {
    if (owner.owner === "commerce-market-catalog") {
      return Response.json(marketCatalog());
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
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === `${STOREFRONT_API_PREFIX}/contents`) {
      return Response.json({
        changePosition: 42,
        complete: true,
        entries: [publishedEntry(page.useKey, "cs", page.contentId)],
      });
    }
    if (pathname === `${STOREFRONT_API_PREFIX}/contents/${page.useKey}`) {
      return Response.json(page);
    }
    return await owners(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
});

afterEach(async () => {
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
    expect(streamed).toMatch(/^<\?xml[^>]*\?>\s*<SHOP>[\s\S]*<\/SHOP>\s*$/u);
    // v1 in stock, v3 out of stock, p2 without variants; v2 has no price.
    const offers = ["v1", "v3", standalone.id].toSorted();
    expect(
      [...streamed.matchAll(/<ITEM_ID>(?<id>[^<]+)<\/ITEM_ID>/gu)]
        .map((match) => match.groups?.id ?? "")
        .toSorted(),
    ).toEqual(offers);
    const items = [...streamed.matchAll(/<SHOPITEM>(?<item>[\s\S]*?)<\/SHOPITEM>/gu)].map(
      (match) => match.groups?.item ?? "",
    );
    const screw = items.find((item) => item.includes("<ITEM_ID>v1</ITEM_ID>"));
    expect(screw).toContain(
      "<URL>https://shop.test/cs/produkt/sroub-din-933-a2?variantDetail=v1</URL>",
    );
    expect(screw).toContain("<IMGURL>https://shop.test/akros/products/product-02.jpg</IMGURL>");
    expect(screw).toContain("<PRICE_VAT>1.21</PRICE_VAT>");
    expect(screw).toContain(
      "<DESCRIPTION>Nerezový &amp; odolný Pro venkovní použití.</DESCRIPTION>",
    );
    const washer = items.find((item) => item.includes("<ITEM_ID>p2</ITEM_ID>"));
    expect(washer).toContain("<PRODUCTNAME>Podložka &lt;M8&gt;</PRODUCTNAME>");
    expect(washer).toContain(
      "<DESCRIPTION>Podložka &lt;M8&gt;. Minimální odběr: 1 ks.</DESCRIPTION>",
    );
    expect(washer).toContain("<URL>https://shop.test/cs/produkt/podlozka-m8</URL>");
    expect(washer).toContain("<PRICE_VAT>12.10</PRICE_VAT>");
    expect(washer).not.toContain("<IMGURL>");
    const reads = catalogReads.filter((read) => read.feed === undefined).length;

    const cached = await get("cs", "heureka.xml", { "accept-encoding": "gzip, br" });
    expect(cached.headers.get("content-encoding")).toBeNull();
    expect(cached.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(cached.headers.get("cache-control")).toBe("private, no-store");
    const etag = cached.headers.get("etag") ?? "";
    expect(etag).not.toBe("");
    expect(await cached.text()).toBe(streamed);

    const google = await get("cs", "google.xml");
    const googleXml = await google.text();
    expect(googleXml).toContain('<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">');
    expect(googleXml).toContain("<g:price>1.21 CZK</g:price>");
    expect(
      [...googleXml.matchAll(/<g:id>(?<id>[^<]+)<\/g:id>/gu)]
        .map((match) => match.groups?.id ?? "")
        .toSorted(),
    ).toEqual(offers);

    const unchanged = await get("cs", "heureka.xml", { "if-none-match": etag });
    expect(unchanged.status).toBe(304);
    // Every feed of the market came from the one walk.
    expect(catalogReads.filter((read) => read.feed === undefined)).toHaveLength(reads);
  });

  it("walks the catalogue page by page, reading on from each next offset, and lists every offer once", async () => {
    extraGroups = 7;
    const response = await get("cs", "heureka.xml");
    const xml = await response.text();
    const ids = [...xml.matchAll(/<ITEM_ID>(?<id>[^<]*)<\/ITEM_ID>/gu)].map(
      (match) => match.groups?.id ?? "",
    );
    const extraIds = Array.from({ length: extraGroups }, (_, index) => extraProduct(index)).flatMap(
      (product) => product.variantRecords.map((record) => record.id),
    );
    expect(ids.toSorted()).toEqual(["v1", "v3", standalone.id, ...extraIds].toSorted());
    // One owner read at a time for a walk: the next offset is known only from the page before.
    expect(mostReading).toBe(1);
  });

  it("answers 404 for a market or a feed that does not exist", async () => {
    const unknownMarket = await get("de", "heureka.xml");
    const unknownFeed = await get("cs", "unknown.xml");
    expect(unknownMarket.status).toBe(404);
    expect(unknownFeed.status).toBe(404);
  });
});

describe("sitemap", () => {
  it("lists published pages alongside the homepage, categories and products of the live market", async () => {
    const { nextRequest } = await import("../support/next-request");
    const request = nextRequest("https://shop.test/sitemap.xml", {
      headers: { host: "shop.test", "x-forwarded-proto": "https" },
    });
    const { default: sitemap } = await import("@/app/sitemap");
    try {
      const entries = await request.run(async () => await sitemap());
      expect(entries.map((entry) => entry.url).toSorted()).toEqual([
        "https://shop.test/cs",
        "https://shop.test/cs/kategorie/din-933",
        "https://shop.test/cs/kategorie/srouby",
        "https://shop.test/cs/o-nas",
        "https://shop.test/cs/produkt/podlozka-m8",
        "https://shop.test/cs/produkt/sroub-din-933-a2",
      ]);
      expect(entries.find((entry) => entry.url.endsWith("/podlozka-m8"))?.alternates).toEqual({
        languages: { cs: "https://shop.test/cs/produkt/podlozka-m8" },
      });
      // The tree and the listing cards only: no product is read with its variant records.
      expect(catalogReads.filter((read) => read.fields === "full")).toEqual([]);
    } finally {
      await request.close();
    }
  });
});
