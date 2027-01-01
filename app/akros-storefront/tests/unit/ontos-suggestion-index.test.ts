import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { Schema } from "effect";
import { fillSuggestionIndexes } from "@/ontos/suggestion-index";
import { POST } from "@/app/api/ontos/search/route";
import { inCatalogTurn } from "@/ontos/catalog-turn";
import { applyLiveFrame, setLiveConnected } from "@/ontos/live-changes";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { publishedArticle, publishedEntry } from "../support/content-fixture";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { suggestionRow } from "../support/suggestion-fixture";
import type { FixtureProduct } from "../support/suggestion-fixture";

const legalEntityId = "71000000-0000-4000-8000-000000000024";
const catalogProductId = "11111111-1111-4111-8111-111111111111";
const catalogVariantId = "22222222-2222-4222-8222-222222222222";
const PRICES = "/portal-account/catalog-page-prices";
const customer = { cookie: "commerce-portal.session_token=fixture-only" };
const ownerQuery = Schema.decodeUnknownSync(
  Schema.Struct({
    view: Schema.Struct({ storefrontCatalog: Schema.JsonObject }),
  }),
);
const categories = [
  { hasChildren: true, id: "c1", name: "Šrouby", parentId: null, position: 1, slug: "srouby" },
  { id: "c2", name: "Šrouby DIN 933", parentId: "c1", position: 1, slug: "din-933" },
];
/** In the owner's name order. */
const catalogue: readonly FixtureProduct[] = [
  { hasPhoto: false, id: "bez-fotky", name: "Hák", sku: "H1", text: "pro šroub" },
  { id: "hacek", name: "Háček", sku: "H2", text: "pro šroub" },
  {
    id: "sada",
    name: "Sada šroubů",
    sku: "S-1",
    variants: [{ id: "s1", name: "Sada", sku: "S-1-A" }],
  },
  { id: "sroub", name: "Šroub", sku: "SR" },
  {
    id: "vruty",
    name: "Vruty DIN 7997",
    sku: "7997",
    variants: [
      { id: "v1", name: "vrut M8 × 30", sku: "7997-830", text: "pozinkovaný" },
      { id: "v2", name: "vrut M8 × 50", sku: "7997-850", text: "nerez" },
      { id: "v3", name: "vrut M8 × 50 černý", sku: "7997-850-C", text: "nerez" },
    ],
  },
];

let network: Awaited<ReturnType<typeof serveHttp>>;
let products: readonly FixtureProduct[];
let revision: number;
let outage: boolean;
let pageSize: number;
let contentGate: Promise<null> | null;
let ownerCalls: Schema.JsonObject[];
let prices: () => Response;
/** Runs after each catalogue page is answered: what staff or an import changes between two pages. */
let afterPage: (offset: number) => void;
let refusedChannel: string | null;
let refusedPage: (offset: number) => boolean;
let pageGate: Promise<null> | null;
/** Orphan variants that only the business shop lists. */
let businessExtra: readonly FixtureProduct[];
let pagesNow: number;
let mostAtOnce: number;

const listedBy = ({ storefrontAppId }: Schema.JsonObject) =>
  storefrontAppId === "akros-b2b" ? [...products, ...businessExtra] : products;

const reads = (mode: string, tree = false) =>
  ownerCalls.filter((query) => query.mode === mode && query.includeCategories === tree);

const ask = async (body: { prices?: true; q: string }, headers: Record<string, string> = {}) => {
  const url = "http://localhost:3070/api/ontos/search";
  const sent = {
    "content-type": "application/json",
    host: "localhost:3070",
    "x-akros-market-locale": "cs",
    ...headers,
  };
  const context = nextRequest(url, { headers: sent });
  try {
    const request = new Request(url, { body: JSON.stringify(body), method: "POST" });
    for (const [name, value] of Object.entries(sent)) {
      request.headers.set(name, value);
    }
    return await context.run(async () => await POST(request));
  } finally {
    await context.close();
  }
};
const answerSchema = Schema.Struct({
  categories: Schema.Array(Schema.Struct({ id: Schema.String, trail: Schema.String })),
  content: Schema.optionalKey(Schema.Array(Schema.Struct({ path: Schema.String }))),
  items: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      priceIsFrom: Schema.Boolean,
      priceMinor: Schema.Finite,
      priceUnavailableReason: Schema.optionalKey(Schema.String),
      priceWithheld: Schema.optionalKey(Schema.Boolean),
      productId: Schema.String,
      variantSku: Schema.optionalKey(Schema.String),
    }),
  ),
  partial: Schema.optionalKey(Schema.Unknown),
  pricesPending: Schema.optionalKey(Schema.Boolean),
  total: Schema.Finite,
});
const search = async (q: string, headers?: Record<string, string>, own?: true) => {
  const response = await ask(own ? { prices: own, q } : { q }, headers);
  expect(response.status).toBe(200);
  return Schema.decodeUnknownSync(answerSchema)(await response.json());
};
const ids = async (q: string) => {
  const { items } = await search(q);
  return items.map(({ productId }) => productId);
};

beforeEach(async () => {
  products = catalogue;
  revision = 1;
  outage = false;
  pageSize = 3;
  afterPage = () => {};
  refusedChannel = null;
  refusedPage = () => false;
  pageGate = null;
  businessExtra = [];
  pagesNow = 0;
  mostAtOnce = 0;
  contentGate = null;
  ownerCalls = [];
  prices = () => new Response(null, { status: 503 });
  const text = publishedArticle({ title: "Jak vybrat vrut", useKey: "blog-vrut" });
  const owners = ownerDouble(async (owner) => {
    if (owner.owner === "commerce-market-catalog") {
      const { associations } = activeMarketCatalog;
      return Response.json({
        ...activeMarketCatalog,
        associations: associations.flatMap((entry) => [
          entry,
          {
            ...entry,
            channel: "B2B",
            storefrontRef: { ...entry.storefrontRef, appId: "akros-b2b" },
          },
        ]),
      });
    }
    const query = ownerQuery(owner.query).view.storefrontCatalog;
    ownerCalls.push(query);
    if (outage) {
      return Response.json({ code: "unavailable" }, { status: 500 });
    }
    if (query.mode === "suggestions") {
      const offset = Number(query.offset ?? 0);
      const next = offset + pageSize;
      const listed = listedBy(query);
      pagesNow += 1;
      mostAtOnce = Math.max(mostAtOnce, pagesNow);
      await setImmediate();
      await pageGate;
      pagesNow -= 1;
      if (refusedPage(offset)) {
        return Response.json({ code: "unavailable" }, { status: 500 });
      }
      const page = Response.json({
        market: catalogMarket,
        products: [],
        revision,
        suggestions: listed.slice(offset, next).map(suggestionRow),
        total: listed.length,
        ...(next < listed.length && { productsNextOffset: next }),
      });
      afterPage(offset);
      return page;
    }
    return Response.json({
      market: catalogMarket,
      products: [],
      revision,
      ...(query.pageSize === 1 && { total: listedBy(query).length }),
      ...(query.includeCategories === true && { categories }),
    });
  });
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (refusedChannel !== null && request.headers.get("ontos-channel") === refusedChannel) {
      return Response.json({ code: "unavailable" }, { status: 500 });
    }
    if (pathname.endsWith(PRICES)) {
      return prices();
    }
    if (pathname.endsWith("/contents")) {
      await contentGate;
      return Response.json({
        changePosition: 1,
        complete: true,
        entries: [publishedEntry(text.useKey, "cs", text.contentId)],
      });
    }
    return pathname.includes("/contents/") ? Response.json(text) : await owners(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  stubStorefrontClient();
});
afterEach(async () => {
  rstest.useRealTimers();
  try {
    await network.idle();
  } finally {
    await network.close();
    rstest.unstubAllEnvs();
  }
});

const namedProduct = (id: string, name: string, more: Partial<FixtureProduct> = {}) => ({
  id,
  name,
  sku: id,
  ...more,
});

describe("the owner's search, answered from memory", () => {
  it("reads the paged catalogue and the tree once, then asks no owner for any word", async () => {
    await fillSuggestionIndexes();
    expect(reads("suggestions").map(({ offset }) => offset)).toEqual([undefined, 2]);
    expect(reads("suggestions")[0]).toEqual({
      includeCategories: false,
      marketId: catalogMarket.marketId,
      mode: "suggestions",
      storefrontAppId: "akros-storefront",
    });
    expect(reads("categories", true)).toHaveLength(1);
    const before = network.requests.length;
    for (const word of ["vr", "vru", "vrut", "hák", "nic takového", "šroub", "7997-850"]) {
      // oxlint-disable-next-line no-await-in-loop -- Words are typed one after the other.
      await search(word);
    }
    expect(network.requests).toHaveLength(before);
  });

  it.each([
    ["DIN7997", ["vruty"]],
    ["din 7997", ["vruty"]],
    ["M8x30", ["vruty"]],
    ["M8 × 30 pozinkovany", ["vruty"]],
    ["vruty nerez", ["vruty"]],
    ["pozinkovany cerny", []],
    ["M8 x 90", []],
    // The name itself, the name's part, then other text; there a photo goes first, else the owner's name order.
    ["sroub", ["sroub", "sada", "hacek", "bez-fotky"]],
  ])("finds and ranks %s", async (query, expected) => {
    expect(await ids(query)).toEqual(expected);
  });

  it.each([
    ["7997-830", { path: "/produkt/vruty?variantIds=v1#product-variants", variantSku: "7997-830" }],
    // An exact SKU wins over the longer SKU that also holds it.
    ["7997-850", { path: "/produkt/vruty?variantIds=v2#product-variants", variantSku: "7997-850" }],
    ["nerez", { path: "/produkt/vruty?variant=nerez#product-variants", priceIsFrom: true }],
    ["DIN 7997", { path: "/produkt/vruty", priceIsFrom: true }],
    ["sada", { path: "/produkt/sada", priceIsFrom: false, variantSku: "S-1-A" }],
  ])("opens the variants %s names", async (query, expected) => {
    const { items } = await search(query);
    expect(items[0]).toMatchObject(expected);
  });

  describe("standards", () => {
    beforeEach(() => {
      pageSize = 50;
      products = [
        // The live case: in name order first, and only its variants carry the standards.
        namedProduct("cerny", "Nerez - Černý design", {
          variants: ["DIN 933", "DIN-933", "ISO 4017", "ČSN 02 1101", "EN 14399"].map(
            (name, index) => ({ id: `c${index}`, name, sku: `C-${index}` }),
          ),
        }),
        namedProduct("z1", "Šroub DIN 933Z1/A2"),
        namedProduct("delsi", "Šroub DIN 9331"),
        namedProduct("csn", "Šroub ČSN 02 1101"),
        namedProduct("din", "Šroub DIN 933/A2"),
        namedProduct("en", "Šroub EN 14399-4"),
        namedProduct("iso", "Šroub DIN EN ISO 4017"),
        namedProduct("kod", "Klíč", {
          sku: "DIN-77-8",
          text: "8591234567890",
          variants: [
            { id: "k1", name: "Klíč malý", sku: "EN-5 X", text: "8590000000017" },
            { id: "k2", name: "Klíč velký", sku: "K-ISO-5", text: "8590000000024" },
          ],
        }),
      ];
    });

    it.each([
      [
        "din",
        ["DIN 933", "din 933", "din933", "DIN-933", "din - 933", "šroub din933", "din933 a2"],
      ],
      [
        "iso",
        ["ISO 4017", "iso4017", "iso-4017", "DIN EN ISO 4017", "din-en-iso-4017", "eniso4017"],
      ],
      ["csn", ["ČSN 02 1101", "csn 021101", "čsn021101", "ČSN-02-1101"]],
      ["en", ["EN 14399", "en14399", "en-14399"]],
    ])("puts the product named after %s first in every spelling", async (first, queries) => {
      for (const query of queries) {
        // oxlint-disable-next-line no-await-in-loop -- One word after the other.
        const [hit] = await ids(query);
        expect([query, hit]).toEqual([query, first]);
      }
    });

    it("gives every spelling the same hits, a longer number after the exact one", async () => {
      const expected = ["din", "z1", "delsi", "cerny"];
      expect(await ids("DIN 933")).toEqual(expected);
      expect(await ids("din933")).toEqual(expected);
      expect(await ids("din-933")).toEqual(expected);
    });

    it("orders the results page the same way", async () => {
      const { searchSuggestions } = await import("@/ontos/suggestion-index");
      const { createOperation } = await import("@ontos/storefront-runtime");
      const { storefrontRuntime } = await import("@/ontos/runtime");
      const operation = storefrontRuntime.runSync(createOperation());
      const { marketId } = catalogMarket;
      try {
        const scope = { channel: "B2C", locale: "cs", marketId } as const;
        const { page } = await searchSuggestions(scope, "din-933", 24, operation);
        expect(page.products.map(({ id }) => id)).toEqual(["din", "z1", "delsi", "cerny"]);
      } finally {
        operation.dispose();
      }
    });

    it.each([
      ["DIN-77-8", undefined],
      ["8591234567890", undefined],
      ["EN-5 X", "EN-5 X"],
      ["K-ISO-5", "K-ISO-5"],
      ["8590000000024", "K-ISO-5"],
    ])("still finds the code %s", async (code, variantSku) => {
      const { items, total } = await search(code);
      expect(total).toBe(1);
      expect(items[0].productId).toBe("kod");
      expect(items[0].variantSku).toBe(variantSku);
    });

    it.each(["DIN 933", "din933", "din-933"])("names the category for %s", async (query) => {
      const { categories: found } = await search(query);
      expect(found.map(({ id }) => id)).toEqual(["c2"]);
    });
  });

  describe("misspelled words", () => {
    beforeEach(() => {
      pageSize = 50;
      products = [
        namedProduct("klic", "Klíč", { text: "pro srouuby" }),
        namedProduct("matice", "Matice M6 A2", { sku: "10066000020004" }),
        namedProduct("vyhrat", "Výhrat"),
        namedProduct("podlozka", "Podložka", {
          variants: [
            { id: "p1", name: "podložka 6x30", sku: "P-630", text: "nerez" },
            { id: "p2", name: "podložka 6x30 černá", sku: "P-631", text: "nerez" },
            { id: "p3", name: "podložka 8x30", sku: "P-830", text: "pozink" },
          ],
        }),
        namedProduct("sroub", "Šroub", { text: "abcd" }),
        namedProduct("sroub-m6", "Šroub M6 A2"),
      ];
    });

    it.each([
      ["šroub", ["sroub", "sroub-m6"]],
      ["sroub", ["sroub", "sroub-m6"]],
      ["srobu", ["sroub", "sroub-m6"]],
      ["šroubb m6", ["sroub-m6"]],
      ["matcie", ["matice"]],
      ["MATCIE a2", ["matice"]],
      ["podložkaa", ["podlozka"]],
      ["podlozzkaa", ["podlozka"]],
      ["matcie podložkaa", []],
      // A word something holds is never guessed, however near a commoner one is.
      ["šrouub", ["klic"]],
      // Two edits in a short word, three in a long one.
      ["mtaciee", []],
      ["podlozzkaaa", []],
      // Too short, and codes, numbers and dimensions.
      ["abd", []],
      ["M7", []],
      ["A3", []],
      ["10066000020005", []],
      ["6x40", []],
      ["matcie M7", []],
      ["sroub6", []],
    ])("reads %s", async (query, expected) => {
      expect(await ids(query)).toEqual(expected);
    });

    it("finds šrouby for šrouub, in the products, the categories and the links", async () => {
      products = products.slice(1);
      const found = await search("šrouub");
      expect(found.items.map(({ productId }) => productId)).toEqual(["sroub", "sroub-m6"]);
      expect(found.categories.map(({ id }) => id)).toEqual(["c1", "c2"]);
      const { items } = await search("podložkaa nerez");
      expect(items[0].path).toBe("/produkt/podlozka?variant=podlozka+nerez#product-variants");
    });

    it.each([
      ["matku nerezz", ["nerez"]],
      ["nerezz matku", ["nerez"]],
      ["matku nerezz m6", ["nerez"]],
      ["matku nerezz m8", []],
    ])("reads %s by all its words, whatever their order", async (query, expected) => {
      products = [
        namedProduct("ocel", "Matky ocel M8"),
        namedProduct("zinek", "Matky zinek M6"),
        namedProduct("nerez", "Matka nerez M6"),
      ];
      expect(await ids(query)).toEqual(expected);
    });

    it("takes a word that only a published text names as typed", async () => {
      await rstest.waitFor(async () => {
        // „Jak vybrat vrut“ is an article, „Výhrat“ a product.
        const { content, items } = await search("vybrat");
        expect([content?.length, items.length]).toEqual([1, 0]);
      });
    });
  });

  it("counts every hit and shows six, with the categories of the tree", async () => {
    products = Array.from({ length: 9 }, (_, index) => ({
      id: `p${index}`,
      name: `Šroub DIN 933 ${index}`,
      sku: `${index}`,
    }));
    const { categories: named, items, total } = await search("din 933");
    expect(items.map(({ productId }) => productId)).toEqual(["p0", "p1", "p2", "p3", "p4", "p5"]);
    expect(total).toBe(9);
    expect(named).toEqual([{ id: "c2", trail: "Šrouby" }]);
  });
});

it("answers completely while the article titles are still read, and names them afterwards", async () => {
  const slow = Promise.withResolvers<null>();
  contentGate = slow.promise;
  const first = await search("vrut").finally(() => slow.resolve(null));
  expect(first).toMatchObject({ items: [{ productId: "vruty" }], total: 1 });
  expect(first.partial).toBeUndefined();
  expect(first.content).toBeUndefined();
  await rstest.waitFor(async () => {
    const next = await search("vrut");
    expect(next.content).toEqual([{ path: "/blog/vrut" }]);
  });
});

const minute = async () => {
  await rstest.advanceTimersByTimeAsync(60_000);
  await network.idle();
};

const headChecked = async (times: number) => {
  await rstest.waitFor(async () => {
    await rstest.advanceTimersByTimeAsync(30_000);
    await network.idle();
    expect(reads("categories").length).toBeGreaterThanOrEqual(times);
  });
};

describe("refresh", () => {
  beforeEach(async () => {
    await fillSuggestionIndexes();
    await network.idle();
    rstest.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });
    // The timer set before the clock was replaced is a real one: start the background reads on this clock.
    const { clearSuggestionIndexes } = await import("@/ontos/suggestion-index");
    clearSuggestionIndexes();
    await fillSuggestionIndexes();
    await network.idle();
    ownerCalls = [];
  });

  it("reads only the head while the revision stands, and everything once it moved", async () => {
    await minute();
    await rstest.waitFor(() => expect(reads("categories")).toHaveLength(1));
    expect(reads("suggestions")).toHaveLength(0);
    products = [{ id: "novy", name: "Vrut nový", sku: "N" }];
    revision = 2;
    // Served from the last index until the new one is whole.
    expect(await ids("vrut")).toEqual(["vruty"]);
    await minute();
    await rstest.waitFor(async () => expect(await ids("vrut")).toEqual(["novy"]));
    expect(reads("suggestions")).toHaveLength(1);
  });

  it("counts ten minutes from the read itself, not from the last check of its revision", async () => {
    const readAt = Date.now();
    for (const checks of [1, 2, 3]) {
      // oxlint-disable-next-line no-await-in-loop -- Minutes pass one after the other.
      await headChecked(checks);
    }
    expect(Date.now() - readAt).toBeLessThan(4 * 60_000);
    expect(reads("suggestions")).toHaveLength(0);
    outage = true;
    rstest.setSystemTime(readAt + 10 * 60_000);
    const pending = ask({ q: "vrut" });
    await rstest.advanceTimersByTimeAsync(5000);
    await rstest.waitFor(async () => {
      await rstest.advanceTimersByTimeAsync(1000);
      expect(ownerCalls.length).toBeGreaterThan(4);
    });
    await rstest.advanceTimersByTimeAsync(5000);
    const refused = await pending;
    expect(refused.status).toBe(503);
  });

  it("keeps the last index through an outage, but never past ten minutes", async () => {
    outage = true;
    await minute();
    expect(await ids("vrut")).toEqual(["vruty"]);
    rstest.setSystemTime(Date.now() + 10 * 60_000);
    const pending = ask({ q: "vrut" });
    await rstest.waitFor(async () => {
      await rstest.advanceTimersByTimeAsync(1000);
      expect(ownerCalls.length).toBeGreaterThan(1);
    });
    await rstest.advanceTimersByTimeAsync(5000);
    const refused = await pending;
    expect(refused.status).toBe(503);
  });
});

const announce = () => applyLiveFrame("event: change\ndata: merchandise");
/** Moves the clock in steps, so reads over the loopback finish inside the time they are given. */
const pass = async (ms: number) => {
  for (let left = ms; left > 0; left -= 500) {
    // oxlint-disable-next-line no-await-in-loop -- Time passes step by step.
    await rstest.advanceTimersByTimeAsync(Math.min(500, left));
    // A step holds a whole chain of reads: the check, the pages, the tree.
    for (let read = 0; read < 12; read += 1) {
      // oxlint-disable-next-line no-await-in-loop -- The reads of one step end before the next one.
      await network.idle();
      // oxlint-disable-next-line no-await-in-loop -- Lets the answered read be kept.
      await setImmediate();
    }
  }
};

const edit = (name: string, moves = true) => {
  products = [{ id: name, name: `Vrut ${name}`, sku: name }];
  revision += moves ? 1 : 0;
  announce();
};

const oneSecond = async () => {
  const over = Promise.withResolvers<null>();
  setTimeout(() => over.resolve(null), 1000);
  await over.promise;
};

describe("the owner's announcements", () => {
  beforeEach(async () => {
    pageSize = 100;
    rstest.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });
    await fillSuggestionIndexes();
    setLiveConnected(true);
    await pass(10_000);
    ownerCalls = [];
  });

  it("make one edit searchable within three seconds, and read the catalogue once", async () => {
    edit("jeden");
    await pass(3000);
    expect(await ids("vrut")).toEqual(["jeden"]);
    await pass(40_000);
    expect(reads("suggestions")).toHaveLength(1);
  });

  it("of one edit wait for one page of a running feed walk, never for the whole walk", async () => {
    let feedPages = 0;
    // A feed walk asks for its next page only after the one before it.
    const feed = async (left: number): Promise<void> => {
      if (left === 0) {
        return;
      }
      await inCatalogTurn("crawler", async () => {
        feedPages += 1;
        mostAtOnce = Math.max(mostAtOnce, pagesNow + 1);
        await oneSecond();
      });
      await feed(left - 1);
    };
    const walking = feed(20);
    edit("jeden");
    await pass(6000);
    expect(await ids("vrut")).toEqual(["jeden"]);
    expect(feedPages).toBeLessThan(10);
    expect(mostAtOnce).toBe(1);
    await pass(20_000);
    await walking;
    expect(feedPages).toBe(20);
  });

  it("of an import are folded: few whole reads, and the last change is shown", async () => {
    for (let change = 1; change <= 100; change += 1) {
      edit(`zmena-${change}`);
      // oxlint-disable-next-line no-await-in-loop -- A hundred changes within one minute.
      await pass(600);
    }
    // The first at once, then after 15 and 30 seconds; the next gap is a minute.
    expect(reads("suggestions")).toHaveLength(3);
    await pass(60_000);
    expect(await ids("vrut")).toEqual(["zmena-100"]);
    expect(reads("suggestions")).toHaveLength(4);
  });

  it("of an hour's import cost at most 34 whole reads, and nobody waits longer than two minutes", async () => {
    let longest = 0;
    for (let change = 1; change <= 720; change += 1) {
      edit(`zmena-${change}`);
      // oxlint-disable-next-line no-await-in-loop -- One change each five seconds.
      await pass(5000);
      // oxlint-disable-next-line no-await-in-loop -- What a shopper finds now.
      const [found] = await ids("vrut");
      const shown = Number(found.replace("zmena-", ""));
      longest = Math.max(longest, (change - shown) * 5);
    }
    expect(reads("suggestions").length).toBeLessThanOrEqual(34);
    expect(longest).toBeLessThanOrEqual(120);
    await pass(125_000);
    expect(await ids("vrut")).toEqual(["zmena-720"]);
  }, 60_000);

  it("a quiet spell after an import make the next edit searchable at once again", async () => {
    for (let change = 1; change <= 60; change += 1) {
      edit(`zmena-${change}`);
      // oxlint-disable-next-line no-await-in-loop -- An import of five minutes.
      await pass(5000);
    }
    await pass(400_000);
    edit("rucni");
    await pass(3000);
    expect(await ids("vrut")).toEqual(["rucni"]);
  });

  it("during a read cause one more after it, while the last list answers", async () => {
    let during = true;
    afterPage = () => {
      if (during) {
        during = false;
        edit("druha");
        edit("treti");
      }
    };
    edit("prvni");
    await pass(3000);
    expect(reads("suggestions")).toHaveLength(1);
    expect(await ids("vrut")).toEqual(["prvni"]);
    await pass(18_000);
    expect(await ids("vrut")).toEqual(["treti"]);
    await pass(40_000);
    expect(reads("suggestions")).toHaveLength(2);
  });

  it("leave the owner its pause after a slow read ends, and cost one more read after it", async () => {
    const walked: { readonly endedAt: number; readonly startedAt: number }[] = [];
    afterPage = () => {
      const startedAt = Date.now();
      // The owner needs a minute for its page, and an edit is saved meanwhile.
      rstest.setSystemTime(startedAt + 60_000);
      walked.push({ endedAt: startedAt + 60_000, startedAt });
      if (walked.length === 1) {
        edit("druha");
      }
    };
    edit("prvni");
    await pass(3000);
    expect(walked).toHaveLength(1);
    await pass(40_000);
    expect(walked).toHaveLength(2);
    expect(walked[1].startedAt - walked[0].endedAt).toBeGreaterThanOrEqual(15_000);
    expect(await ids("vrut")).toEqual(["druha"]);
    await pass(60_000);
    expect(walked).toHaveLength(2);
  });

  it("of a market offer are read although the revision stands, but no more than once in two minutes", async () => {
    edit("nabidka", false);
    await pass(3000);
    expect(await ids("vrut")).toEqual(["nabidka"]);
    for (let write = 0; write < 50; write += 1) {
      announce();
      // oxlint-disable-next-line no-await-in-loop -- Fifty writes within 50 seconds that change nothing here.
      await pass(1000);
    }
    expect(reads("suggestions")).toHaveLength(1);
    // A product edit among them does not wait for that minute.
    // The hub announces a commit 250 ms after it, never in the instant a check began.
    await pass(700);
    edit("uprava");
    await pass(3000);
    expect(await ids("vrut")).toEqual(["uprava"]);
    expect(reads("suggestions")).toHaveLength(2);
  });

  it("that failed to be read are read again without another one", async () => {
    outage = true;
    edit("vypadek");
    await pass(3000);
    outage = false;
    expect(await ids("vrut")).toEqual(["vruty"]);
    await pass(20_000);
    expect(await ids("vrut")).toEqual(["vypadek"]);
  });

  it("whose revision check failed are read soon after the owner recovers, not a minute later", async () => {
    edit("prvni");
    await pass(20_000);
    outage = true;
    edit("druha");
    await pass(3000);
    outage = false;
    await pass(8000);
    expect(await ids("vrut")).toEqual(["druha"]);
  });

  it("missing: a reconnect compares only the revision, and the minute check finds a change", async () => {
    setLiveConnected(false);
    await pass(3000);
    setLiveConnected(true);
    await pass(5000);
    expect(reads("categories")).toHaveLength(1);
    expect(reads("suggestions")).toHaveLength(0);
    setLiveConnected(false);
    products = [{ id: "potichu", name: "Vrut potichu", sku: "P" }];
    revision += 1;
    await pass(62_000);
    expect(await ids("vrut")).toEqual(["potichu"]);
    expect(reads("suggestions")).toHaveLength(1);
  });
});

it("asks a failing owner once for many words at boot and recovers by itself", async () => {
  outage = true;
  await fillSuggestionIndexes();
  const asked = ownerCalls.length;
  const responses = await Promise.all(["vr", "vru", "vrut"].map(async (q) => await ask({ q })));
  expect(responses.map(({ status }) => status)).toEqual([503, 503, 503]);
  expect(ownerCalls).toHaveLength(asked);
  outage = false;
  ownerCalls = [];
  // No word is typed: the index asks again by its own timer.
  await rstest.waitFor(() => expect(reads("suggestions")).toHaveLength(2), {
    timeout: 8000,
  });
  await network.idle();
  expect(await ids("vrut")).toEqual(["vruty"]);
}, 12_000);

const numbered = (count: number): FixtureProduct[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `p${index}`,
    name: `Matice ${String(index).padStart(4, "0")}`,
    sku: `sku-${index}-`,
  }));
const hide = (id: string) => {
  products = products.filter((product) => product.id !== id);
  revision += 1;
};
const walks = () => reads("suggestions").filter(({ offset }) => offset === undefined).length;

const offsets = () => reads("suggestions").map(({ offset }) => offset);

describe("a catalogue that changes while its pages are read", () => {
  beforeEach(() => {
    products = numbered(1289);
    pageSize = 500;
    rstest.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });
  });

  it.each([
    ["one is hidden", false],
    ["one is hidden and another added, so the total stands", true],
  ])(
    "loses no product when %s after the first page, in one walk and one more",
    async (_, added) => {
      let done = false;
      afterPage = () => {
        if (!done) {
          done = true;
          hide("p10");
          if (added) {
            products = [...products, { id: "new", name: "Matice 9999", sku: "sku-new-" }];
          }
        }
      };
      await fillSuggestionIndexes();
      expect(offsets()).toEqual([undefined, 480, 960]);
      expect(await ids("sku-500-")).toEqual(["p500"]);
      await pass(20_000);
      expect(offsets()).toEqual([undefined, 480, 960, undefined, 480, 960]);
      expect(await ids("sku-10-")).toEqual([]);
      const { total } = await search("matice");
      expect(total).toBe(products.length);
      await pass(60_000);
      expect(walks()).toBe(2);
    },
  );

  it("is filled at boot by one walk under an import that moves the revision with every read", async () => {
    afterPage = () => {
      revision += 1;
    };
    await fillSuggestionIndexes();
    const { total } = await search("matice");
    expect(total).toBe(1289);
    expect(walks()).toBe(1);
  });

  it("is filled at boot by one walk even when a product disappears with every read", async () => {
    let hidden = 0;
    afterPage = () => {
      hide(`p${hidden}`);
      hidden += 1;
    };
    await fillSuggestionIndexes();
    expect(walks()).toBe(1);
    // Everything still sold is there, whichever pages it moved between.
    const found = await Promise.all(
      products.slice(470, 520).map(async ({ id, sku }) => [id, await ids(sku)]),
    );
    expect(found).toEqual(products.slice(470, 520).map(({ id }) => [id, [id]]));
  });

  it("starts over, never with a gap, when more moved than two pages overlap", async () => {
    let done = false;
    afterPage = () => {
      if (!done) {
        done = true;
        products = products.slice(30);
        revision += 1;
      }
    };
    await fillSuggestionIndexes();
    await pass(26_000);
    const { total } = await search("matice");
    expect(total).toBe(1259);
    expect(await ids("sku-505-")).toEqual(["p505"]);
  });
});

describe("a page that fails", () => {
  let failing: (offset: number) => boolean;
  beforeEach(() => {
    products = numbered(1289);
    pageSize = 500;
    failing = () => false;
    refusedPage = (offset) => failing(offset);
    rstest.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });
  });

  it("is read again after a pause, without the pages before it", async () => {
    let failures = 1;
    failing = (offset) => {
      failures -= offset === 960 ? 1 : 0;
      return offset === 960 && failures >= 0;
    };
    await fillSuggestionIndexes();
    expect(offsets()).toEqual([undefined, 480, 960]);
    await pass(6000);
    expect(offsets()).toEqual([undefined, 480, 960, 960]);
    const { total } = await search("matice");
    expect(total).toBe(1289);
  });

  it("is asked for less and less often while the owner stays down", async () => {
    failing = (offset) => offset === 480;
    await fillSuggestionIndexes();
    await pass(200_000);
    // After 5, 10, 20, 40, 60 and 60 seconds.
    expect(offsets()).toEqual([undefined, 480, 480, 480, 480, 480, 480, 480]);
  });

  it("keeps the pages held when the revision moves meanwhile, and one more walk brings the change", async () => {
    let failures = 1;
    failing = (offset) => {
      if (offset !== 480 || failures === 0) {
        return false;
      }
      failures -= 1;
      hide("p10");
      return true;
    };
    await fillSuggestionIndexes();
    await pass(6000);
    expect(offsets()).toEqual([undefined, 480, 480, 960]);
    expect(await ids("sku-500-")).toEqual(["p500"]);
    await pass(20_000);
    expect(walks()).toBe(2);
    expect(await ids("sku-10-")).toEqual([]);
  });
});

it("says that the search is unavailable until the whole list is there, never that it is complete", async () => {
  products = numbered(1289);
  pageSize = 500;
  refusedPage = (offset) => offset === 960;
  await fillSuggestionIndexes();
  const response = await ask({ q: "matice" });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ message: expect.any(String) });
});

it("answers within two seconds while the first list is still being read", async () => {
  const slow = Promise.withResolvers<null>();
  pageGate = slow.promise;
  const startedAt = Date.now();
  const response = await ask({ q: "vrut" });
  expect(response.status).toBe(503);
  expect(Date.now() - startedAt).toBeLessThan(4000);
  slow.resolve(null);
  pageGate = null;
  await rstest.waitFor(async () => expect(await ids("vrut")).toEqual(["vruty"]));
});

const totals = async (query: string) => {
  const { createOperation } = await import("@ontos/storefront-runtime");
  const { storefrontRuntime } = await import("@/ontos/runtime");
  const { searchSuggestions } = await import("@/ontos/suggestion-index");
  const operation = storefrontRuntime.runSync(createOperation());
  const { marketId } = catalogMarket;
  try {
    const [retail, business] = await Promise.all(
      (["B2C", "B2B"] as const).map(
        async (channel) =>
          await searchSuggestions({ channel, locale: "cs", marketId }, query, 6, operation),
      ),
    );
    return { B2B: business.page.total, B2C: retail.page.total };
  } finally {
    operation.dispose();
  }
};

describe("two channels", () => {
  beforeEach(() => {
    rstest.stubEnv("AKROS_B2B_HOSTS", "business.test");
    rstest.stubEnv("AKROS_B2B_CLIENT_ID", "business-test-client");
    rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "test-only");
  });
  it("read the catalogue once when both list the same", async () => {
    await fillSuggestionIndexes();
    expect(offsets()).toEqual([undefined, 2]);
    expect(reads("categories", true)).toHaveLength(1);
    expect(await totals("vrut")).toEqual({ B2B: 1, B2C: 1 });
    expect(offsets()).toHaveLength(2);
  });

  it("read it each for itself when the business shop lists another count", async () => {
    businessExtra = [{ id: "sirotek", name: "Vrut sirotek", sku: "O" }];
    await fillSuggestionIndexes();
    expect(await totals("sirotek")).toEqual({ B2B: 1, B2C: 0 });
  });

  it("never read two pages at once", async () => {
    businessExtra = [{ id: "sirotek", name: "Vrut sirotek", sku: "O" }];
    await fillSuggestionIndexes();
    expect(mostAtOnce).toBe(1);
    rstest.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { clearSuggestionIndexes } = await import("@/ontos/suggestion-index");
    clearSuggestionIndexes();
    await fillSuggestionIndexes();
    setLiveConnected(true);
    await pass(5000);
    revision += 1;
    announce();
    await pass(20_000);
    expect(walks()).toBeGreaterThanOrEqual(6);
    expect(mostAtOnce).toBe(1);
  });
});

it("fills the retail index while the business channel cannot be read", async () => {
  rstest.stubEnv("AKROS_B2B_HOSTS", "business.test");
  rstest.stubEnv("AKROS_B2B_CLIENT_ID", "business-test-client");
  rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "test-only");
  refusedChannel = "B2B";
  await fillSuggestionIndexes();
  const before = network.requests.length;
  // The request names the retail host, so it is answered from the retail index.
  expect(await ids("vrut")).toEqual(["vruty"]);
  expect(network.requests).toHaveLength(before);
});

const priceReads = () => network.requests.filter(({ url }) => url.endsWith(PRICES));

describe("a signed-in customer", () => {
  const linked = {
    catalogProductId,
    catalogVariantId,
    id: "linked",
    name: "Vrut vlastní",
    priceMinor: 100,
    sku: "L",
  };
  beforeEach(() => {
    products = [linked, { id: "public", name: "Vrut veřejný", priceMinor: 200, sku: "P" }];
    rstest.stubEnv(
      "ONTOS_STOREFRONT_ERP_OFFERS",
      JSON.stringify({
        [legalEntityId]: {
          channelId: "B2C",
          currencyCode: "CZK",
          marketId: "cz",
          unitId: "44444444-4444-4444-8444-444444444444",
          unitQuantity: "1",
        },
      }),
    );
  });

  it("gets hits at once without the public price, then their own price", async () => {
    prices = () =>
      Response.json({
        outcome: "PRICED",
        prices: [
          {
            currencyCode: "CZK",
            netAmount: "0.80",
            outcome: "PRICE_FOUND",
            priceGroupId: "33333333-3333-4333-8333-333333333333",
            variantId: catalogVariantId,
          },
        ],
      });
    const first = await search("vrut", customer);
    expect(first.pricesPending).toBe(true);
    expect(first.items).toMatchObject([
      { priceMinor: 0, priceWithheld: true, productId: "linked" },
      { priceMinor: 242, productId: "public" },
    ]);
    expect(priceReads()).toHaveLength(0);
    const second = await search("vrut", customer, true);
    expect(second.pricesPending).toBeUndefined();
    expect(second.items).toMatchObject([
      { priceMinor: 97, productId: "linked" },
      { priceMinor: 242, productId: "public" },
    ]);
    expect(second.items[0].priceWithheld).toBeUndefined();
    expect(priceReads()).toHaveLength(1);
  });

  it("is shown no amount, never the public one, when the price stays undecided", async () => {
    const { items, pricesPending } = await search("vrut", customer, true);
    expect(pricesPending).toBeUndefined();
    expect(items[0]).toMatchObject({
      priceMinor: 0,
      priceUnavailableReason: "missing-price",
      productId: "linked",
    });
    expect(items[0].priceWithheld).toBeUndefined();
  });

  it("differs from a guest, who sees the public price in the first answer", async () => {
    const { items, pricesPending } = await search("vrut");
    expect(pricesPending).toBeUndefined();
    expect(items[0]).toMatchObject({ priceMinor: 121, productId: "linked" });
  });
});
