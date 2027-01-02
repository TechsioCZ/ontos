import { Predicate, Schema } from "effect";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  rstest,
} from "@rstest/core";
import type { CartLine } from "@/features/cart/cart-state";
import { clearCheckedUnits, readProducts } from "@/ontos/catalog-server";
import { clearFreshReads } from "@/ontos/fresh-read";
import { quoteCart } from "@/ontos/quote";
import { clearSharedReads } from "@/ontos/shared-read";
import { POST } from "@/app/api/ontos/cart/route";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { STOREFRONT_API_PREFIX } from "../support/storefront-api";

// The process keeps full product answers of several ages: a landing warms its groups,
// a search hit reads one size.
const SELLER = "71000000-0000-4000-8000-000000000024";
const PRODUCT = "11111111-1111-4111-8111-111111111111";
const sizes = [
  { catalogVariantId: "22222222-2222-4222-8222-222222222221", id: "cart-size" },
  { catalogVariantId: "22222222-2222-4222-8222-222222222222", id: "other-size" },
] as const;
type Size = (typeof sizes)[number]["id"];

/** The catalogue as the owner holds it now: every change is a new revision. */
let owner = { net: 100, revision: 3 };
/** The owner's total names its revision, so an answer of an earlier one is told apart. */
const totalAt = (revision: number) => ({
  totalMinor: 1000 * revision,
  totalVatMinor: 100 * revision,
});
const grossOf = (net: number) => Math.round(net * 1.21);

const decodeCatalogQuery = Schema.decodeUnknownSync(
  Schema.Struct({
    view: Schema.Struct({
      storefrontCatalog: Schema.Struct({
        mode: Schema.optionalKey(Schema.String),
        variantIds: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    }),
  }),
);
const decodeTotalQuestion = Schema.decodeUnknownSync(
  Schema.Struct({
    command: Schema.Struct({ dryRun: Schema.Literal(true) }),
    expectedRevision: Schema.Number,
  }),
);
const decodePriceQuestion = Schema.decodeUnknownSync(
  Schema.Struct({ variants: Schema.Array(Schema.Struct({ variantId: Schema.String })) }),
);

/** What the cart check asked and was answered, in order. */
const events: string[] = [];
let checking = false;
/** Set: the check's fresh products are answered only once the owner was asked for the total. */
let totalAsked: PromiseWithResolvers<null> | null = null;
let totalFails = false;
/** Set: a page's products are read, but their answer is held back. */
let pageHeld: Record<"answer" | "read", PromiseWithResolvers<null>> | null = null;
const totals = () => events.filter((event) => event.startsWith("total"));

const product = (only: readonly string[] | undefined) => ({
  active: true,
  availability: "IN_STOCK",
  catalogProductId: PRODUCT,
  id: "p",
  minimumQuantity: 1,
  name: "Vruty",
  slug: "vruty",
  variantRecords: sizes
    .filter(({ id }) => only === undefined || only.includes(id))
    .map((size) => ({
      ...size,
      active: true,
      availability: "IN_STOCK",
      grossPriceMinor: grossOf(owner.net),
      minimumQuantity: 1,
      name: size.id,
      priceMinor: owner.net,
      priceTiers: [
        {
          minimumQuantity: 1,
          priceExcludingVatMinor: owner.net,
          priceMinor: grossOf(owner.net),
        },
      ],
      sku: size.id,
      stockOnHand: 1000,
    })),
  variantSummary: {
    count: sizes.length,
    minGrossPriceMinor: grossOf(owner.net),
    stockOnHand: 1000,
    units: ["ks"],
  },
  vatRate: 21,
});

const line: CartLine = {
  imageAlt: "",
  imageSrc: "",
  minimumQuantity: 1,
  name: "Vruty",
  priceExcludingVatMinor: 100,
  priceMinor: 121,
  productId: "p",
  quantity: 2,
  sku: "cart-size",
  slug: "vruty",
  stockCount: 1000,
  unit: "ks",
  variantId: "cart-size",
  vatRate: 21,
};

let network: Awaited<ReturnType<typeof serveHttp>>;
const decodeReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
/** The diagnostic lines of the checks since the last reset. */
const stdoutWrite = rstest.spyOn(process.stdout, "write");
const reported = () =>
  stdoutWrite.mock.calls.flatMap(([written]) =>
    Predicate.isString(written) && written.startsWith('{"event":"storefront.quote"')
      ? [decodeReport(written)]
      : [],
  );

beforeAll(async () => {
  const owners = ownerDouble(async (call) => {
    if (call.path === "/merchandise/actions/place-storefront-order") {
      const { expectedRevision } = decodeTotalQuestion(call.query);
      events.push(`total asked at ${expectedRevision}`);
      totalAsked?.resolve(null);
      return totalFails
        ? Response.json({ code: "unavailable" }, { status: 503 })
        : Response.json({
            storefrontOrder: { issues: [], outcome: "VALID", ...totalAt(owner.revision) },
          });
    }
    if (call.readName === "current-market-catalog") {
      return Response.json(activeMarketCatalog);
    }
    const { mode, variantIds } = decodeCatalogQuery(call.query).view.storefrontCatalog;
    const products = mode === "categories" ? [] : [product(variantIds)];
    const answer = { market: catalogMarket, products, revision: owner.revision };
    if (checking && mode !== "categories") {
      await totalAsked?.promise;
      events.push(`products answered at ${answer.revision}`);
    } else if (mode !== "categories" && pageHeld !== null) {
      pageHeld.read.resolve(null);
      await pageHeld.answer.promise;
    }
    return Response.json(answer);
  });
  network = await serveHttp(async (request) => {
    if (
      new URL(request.url).pathname !==
      `${STOREFRONT_API_PREFIX}/portal-account/catalog-page-prices`
    ) {
      return await owners(request);
    }
    const { variants } = decodePriceQuestion(await request.json());
    events.push("customer prices asked");
    return Response.json({
      outcome: "PRICED",
      prices: variants.map(({ variantId }) => ({ outcome: "NO_APPLICABLE_PRICE", variantId })),
    });
  });
  rstest.stubEnv("AKROS_TIMING_UNTIL_MS", String(Date.now() + 60_000));
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", SELLER);
  rstest.stubEnv(
    "ONTOS_STOREFRONT_ERP_OFFERS",
    JSON.stringify({
      [SELLER]: {
        channelId: "B2C",
        currencyCode: "CZK",
        marketId: "cz",
        unitId: "55555555-5555-4555-8555-555555555555",
        unitQuantity: "1",
      },
    }),
  );
});

afterAll(async () => {
  await network.close();
  rstest.restoreAllMocks();
  rstest.unstubAllEnvs();
});

beforeEach(() => {
  // The catalog's head speaks for the next moments only: here they do not pass.
  rstest.useFakeTimers({ toFake: ["Date"] });
  clearSharedReads();
  clearCheckedUnits();
  owner = { net: 100, revision: 3 };
  totalFails = false;
  events.length = 0;
});

afterEach(async () => {
  // A check that never asked for its total leaves the products waiting: let the server end them.
  totalAsked?.resolve(null);
  totalAsked = null;
  pageHeld?.answer.resolve(null);
  pageHeld = null;
  await network.idle();
  rstest.useRealTimers();
});

const inRequest = async <A>(cookie: string, work: () => Promise<A>): Promise<A> => {
  const context = nextRequest(`${network.origin}/api/ontos/cart`, {
    headers: { "x-akros-market-locale": "cs" },
  });
  if (cookie !== "") {
    context.request.headers.set("cookie", cookie);
  }
  context.request.headers.set("host", new URL(network.origin).host);
  try {
    return await context.run(work);
  } finally {
    await context.close();
  }
};

/** A landing's read of whole groups, which no later change reads again. */
const landed = async () => {
  await inRequest("", async () => {
    await readProducts({ offset: 0, pageSize: 1, productIds: ["p"] }, "full", false, {
      renewable: false,
      shared: true,
    });
  });
};
/** A signed-in search hit's read of the one size it stands for. */
const found = async (size: Size) => {
  await inRequest("", async () => {
    await readProducts({ pageSize: 1, productIds: ["p"], variantIds: [size] }, "full", false, {
      renewable: false,
      shared: true,
    });
  });
};
/** The owner's catalogue changes, and the next read learns of it. */
const changed = (net = owner.net, revision = owner.revision + 1) => {
  owner = { net, revision };
  clearFreshReads();
};

const shoppers = [
  { cookie: "", customer: false, shopper: "a guest" },
  {
    cookie: "commerce-portal.session_token=fixture-only",
    customer: true,
    shopper: "a signed-in customer without prices of their own",
  },
] as const;
type Shopper = (typeof shoppers)[number];

const check = async ({ cookie, customer }: Shopper) => {
  events.length = 0;
  stdoutWrite.mockClear();
  checking = true;
  try {
    return await inRequest(
      cookie,
      async () =>
        await quoteCart({ lines: [line], version: 3 }, undefined, undefined, { customer }),
    );
  } finally {
    checking = false;
    if (pageHeld === null) {
      await network.idle();
    }
  }
};
/** A check whose total is asked beside its fresh products: in turn, they would wait forever. */
const checkAtOnce = async (shopper: Shopper) => {
  totalAsked = Promise.withResolvers();
  const quote = await check(shopper);
  expect(events.filter((event) => event !== "customer prices asked")).toEqual([
    `total asked at ${owner.revision}`,
    `products answered at ${owner.revision}`,
  ]);
  expect(quote).toMatchObject({ canCheckout: true, totals: totalAt(owner.revision) });
  expect(reported()).toMatchObject([
    {
      audience: shopper.customer ? "customer" : "guest",
      decision: "reused",
      outcome: "completed",
      ownerCalls: 1,
      speculation: "asked",
    },
  ]);
};

describe.each(shoppers)("the early total of $shopper", (shopper) => {
  const asked = shopper.customer ? 1 : 0;

  it("is not asked from an older answer once a newer one names another size", async () => {
    await landed();
    changed();
    await found("other-size");
    const quote = await check(shopper);
    expect(totals()).toEqual(["total asked at 4"]);
    expect(events.at(-1)).toBe("total asked at 4");
    expect(events.filter((event) => event === "customer prices asked")).toHaveLength(asked);
    expect(quote).toMatchObject({ canCheckout: true, priceChanged: false, totals: totalAt(4) });
  });

  it("is still asked beside the fresh products when the newest names the cart's size", async () => {
    await landed();
    changed();
    await found("cart-size");
    await checkAtOnce(shopper);
    await checkAtOnce(shopper);
  });

  it("is not asked from an older answer while the newer one is still on its way", async () => {
    await landed();
    changed();
    const held = { answer: Promise.withResolvers<null>(), read: Promise.withResolvers<null>() };
    pageHeld = held;
    const late = found("other-size");
    await held.read.promise;
    const quote = await check(shopper);
    expect(totals()).toEqual(["total asked at 4"]);
    expect(quote).toMatchObject({ canCheckout: true, totals: totalAt(4) });
    held.answer.resolve(null);
    await late;
    pageHeld = null;
    await checkAtOnce(shopper);
  });

  it("keeps being asked at once when a higher number of another time is still kept", async () => {
    // The owner's numbers began again lower: the kept 9 says nothing about the catalogue of now.
    changed(owner.net, 9);
    await found("other-size");
    changed(owner.net, 3);
    await found("cart-size");
    await checkAtOnce(shopper);
    await checkAtOnce(shopper);
  });

  it("totals a changed price once, at the current price", async () => {
    await landed();
    changed(110);
    await found("other-size");
    const quote = await check(shopper);
    expect(totals()).toEqual(["total asked at 4"]);
    expect(quote).toMatchObject({ canCheckout: true, priceChanged: true, totals: totalAt(4) });
    expect(quote.cart.lines[0]?.priceExcludingVatMinor).toBe(110);
  });

  it("fails the check with its one total, and the next check asks the owner again", async () => {
    await landed();
    changed();
    await found("other-size");
    totalFails = true;
    await expect(check(shopper)).rejects.toThrow("503");
    expect(totals()).toEqual(["total asked at 4"]);
    expect(reported()).toMatchObject([{ decision: "fresh", outcome: "failed", ownerCalls: 1 }]);
    totalFails = false;
    const quote = await check(shopper);
    expect(totals()).toEqual(["total asked at 4"]);
    expect(quote).toMatchObject({ canCheckout: true, totals: totalAt(4) });
  });
});

it("tells a check whose shopper left from one that failed", async () => {
  stdoutWrite.mockClear();
  await expect(
    inRequest(
      "",
      async () =>
        await quoteCart({ lines: [line], version: 3 }, undefined, undefined, {
          signal: AbortSignal.abort(),
        }),
    ),
  ).rejects.toThrow();
  expect(totals()).toEqual([]);
  expect(reported()).toMatchObject([{ decision: "none", outcome: "aborted", ownerCalls: 0 }]);
});

it("carries the trace of a cart request to the owner's check of its total, not to shared reads", async () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  network.requests.length = 0;
  const context = nextRequest(`${network.origin}/api/ontos/cart`, {
    body: JSON.stringify({ cart: { lines: [line], version: 3 } }),
    headers: {
      "content-type": "application/json",
      traceparent: `00-${traceId}-00f067aa0ba902b7-00`,
      "x-akros-market-locale": "cs",
    },
    method: "POST",
  });
  context.request.headers.set("host", new URL(network.origin).host);
  stdoutWrite.mockClear();
  const response = await context.run(async () => await POST(context.request));
  await context.close();
  expect(response.status).toBe(200);
  await network.idle();
  expect(reported()).toMatchObject([{ outcome: "completed", traceId }]);
  // The route's own timing carries that trace too, whatever the caller's sampling flag says.
  const ms = expect.any(Number);
  const timings = stdoutWrite.mock.calls.flatMap(([written]) =>
    Predicate.isString(written) && written.includes('"storefront.ingress.route"')
      ? [decodeReport(written)]
      : [],
  );
  expect(timings).toEqual([
    {
      abortedMs: null,
      event: "storefront.ingress.route",
      phases: { admission: ms, body: ms, encoding: ms, quote: ms, validation: ms },
      route: "quote",
      startedAt: ms,
      status: 200,
      stoppedIn: null,
      totalMs: ms,
      traceId,
    },
  ]);
  const sent = network.requests.map(({ headers, url }) => ({
    path: new URL(url).pathname,
    traceparent: headers.get("traceparent"),
  }));
  const checks = sent.filter(({ path }) => path.endsWith("/currency-aware/orders"));
  expect(checks.length).toBeGreaterThan(0);
  for (const { traceparent } of checks) {
    expect(traceparent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`, "u"));
  }
  // The market directory, like the token, serves every request.
  const shared = sent.filter(({ path }) => /\/(?:token|market-catalog)$/u.test(path));
  expect(shared.length).toBeGreaterThan(0);
  expect(shared.every(({ traceparent }) => traceparent === null)).toBe(true);
});
