import type { readProducts as catalogRead } from "@/ontos/catalog-server";
import { createOperation, OperationError } from "@ontos/storefront-runtime";
import { Layer, ManagedRuntime, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { discountedNetMinor } from "@app/shared-contracts/order-line-amounts";
import { projectProducts } from "@/ontos/catalog-projection";
import {
  clearSharedReads,
  createSharedReader,
  renewSharedReads,
  sharedReadsSettled,
} from "@/ontos/shared-read";
import {
  createCustomerPriceReader,
  createVariantRecordStarter,
  createVariantRecordWarmUp,
  dealerDiscountOf,
  groupPriceClaimOf,
  isWarmUpDue,
} from "@/ontos/customer-prices";
import type { CustomerPriceAccountPort } from "@/ontos/customer-prices";
import { markLandingAnswered, READY_WITHOUT_SEARCH_S } from "@/ontos/readiness";
import { internalOrigin, WARM_UP_AGENT, warmUpHeaders } from "@/ontos/shopper-requests";
import { nextRequest } from "../support/next-request";

const portalRequest = rstest.fn<CustomerPriceAccountPort["portalRequest"]>();
const requestPortal = rstest.fn<CustomerPriceAccountPort["requestPortal"]>();
const warmUpDue = rstest.fn<() => Promise<boolean>>();
const logError = rstest.fn<(...data: readonly unknown[]) => void>();
const readProducts = rstest.fn<typeof catalogRead>();
const withCustomerPrices = createCustomerPriceReader(
  { portalRequest, requestPortal },
  async () => ({ readProducts }),
);
const withSearchHitPrices = createCustomerPriceReader(
  { portalRequest, requestPortal },
  async () => ({ readProducts }),
  true,
);
const startVariantRecords = createVariantRecordStarter(async () => ({ readProducts }));
const warmVariantRecords = createVariantRecordWarmUp(async () => ({ readProducts }), warmUpDue);
const fixtureOrigin = "https://fixture.invalid";

// Isolated contract fixtures, not AKROS customer bindings or assertions about live prices.
const legalEntityId = "66666666-6666-4666-8666-666666666666";
const productId = "11111111-1111-4111-8111-111111111111";
const variantId = "22222222-2222-4222-8222-222222222222";
const unitId = "44444444-4444-4444-8444-444444444444";
const groupId = "33333333-3333-4333-8333-333333333333";
const sharedPage = (eligibility: { discountsExcluded?: boolean } = {}, sku = "FIXTURE-ONLY") =>
  projectProducts({
    products: [
      {
        active: true,
        availability: "IN_STOCK",
        catalogProductId: productId,
        catalogVariantId: variantId,
        ...eligibility,
        currentPriceMinor: 100,
        grossPriceMinor: 121,
        id: "fixture-product",
        name: "Contract fixture",
        sku,
        slug: "fixture-product",
        stockOnHand: 10,
        vatRate: 21,
      },
    ],
    revision: 1,
  });
/** The edge's answer of each variant (`portal-account.prices`). */
const noGroupPrice = {
  currencyCode: "CZK",
  netAmount: "1.000000000",
  outcome: "PRICE_FOUND",
  variantId,
};
const groupPrice = { ...noGroupPrice, priceGroupId: groupId };
const refusals = ["PRICING_CONFLICT", "PRICING_CONFIGURATION_ERROR", "PRICING_INDETERMINATE"].map(
  (outcome) => ({ outcome, variantId }),
);
const answer = (prices: readonly unknown[]) => {
  rstest.mocked(portalRequest).mockResolvedValue(Response.json({ outcome: "PRICED", prices }));
};
type Page = Parameters<typeof withCustomerPrices>[0];
const inOperation = async (
  read: (operation: Parameters<typeof withCustomerPrices>[1]) => Promise<Page>,
) => {
  const runtime = ManagedRuntime.make(Layer.empty);
  try {
    const operation = await runtime.runPromise(createOperation());
    try {
      return await read(operation);
    } finally {
      operation.dispose();
    }
  } finally {
    await runtime.dispose();
  }
};

const readPrices = async (page: Page, failClosed: boolean) =>
  await inOperation(async (operation) => await withCustomerPrices(page, operation, failClosed));
const readHits = async (page: Page) =>
  await inOperation(async (operation) => await withSearchHitPrices(page, operation));
const readShown = async (page: Page) => await readPrices(page, false);

const stubPriceScope = () => {
  rstest.stubEnv(
    "ONTOS_STOREFRONT_ERP_OFFERS",
    JSON.stringify({
      [legalEntityId]: {
        channelId: "B2C",
        currencyCode: noGroupPrice.currencyCode,
        marketId: "cz",
        unitId,
        unitQuantity: "1",
      },
    }),
  );
};

beforeEach(() => {
  rstest.clearAllMocks();
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  stubPriceScope();
  rstest.mocked(requestPortal).mockResolvedValue({
    cookie: "commerce-portal.session_token=fixture-only",
    origin: fixtureOrigin,
  });
  warmUpDue.mockResolvedValue(false);
  rstest.spyOn(console, "error").mockImplementation(logError);
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, "ontosLandingAnswered");
  rstest.restoreAllMocks();
  rstest.unstubAllEnvs();
});

const listing = (count: number, groups = 3) => {
  const products = Array.from({ length: groups }, (_, index) => index + 1).map((id) => ({
    catalogProductId: `${String(id).padStart(8, "9")}${productId.slice(8)}`,
    id: `group-${id}`,
    slug: `group-${id}`,
    variantSummary: { count, minGrossPriceMinor: 121 },
    vatRate: 21,
  }));
  const prices = products.map(({ catalogProductId }) => ({
    ...groupPrice,
    netAmount: "0.80",
    variantId: catalogProductId,
  }));
  answer(prices);
  const full = products.map((product) => ({
    ...product,
    variantRecords: Array.from({ length: count }, (_, index) => ({
      catalogVariantId: index === 0 ? product.catalogProductId : undefined,
      grossPriceMinor: 121,
      id: `${product.id}-${index}`,
      priceMinor: 100,
    })),
  }));
  return { full, page: projectProducts({ products, revision: 1 }) };
};

it("picks the customer's cheapest in-stock variant, not a cheaper backorder or a later break", async () => {
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
  const { full } = listing(2);
  const [product] = full;
  const page = projectProducts({
    products: [
      {
        ...product,
        variantRecords: [
          { ...product.variantRecords[0], availability: "OUT_OF_STOCK", stockOnHand: 0 },
          {
            ...product.variantRecords[1],
            availability: "IN_STOCK",
            priceTiers: [{ minimumQuantity: 500, priceExcludingVatMinor: 50, priceMinor: 61 }],
            stockOnHand: 500,
          },
        ],
      },
    ],
    revision: 1,
  });
  const result = await readPrices(page, true);
  expect(result.products[0]?.detail.variants[0]?.priceMinor).toBe(97);
  expect(result.products[0]?.variantSummary).toMatchObject({
    minGrossPriceMinor: 121,
    minNetPriceMinor: 100,
  });
});

it("drops the sale price only of the group's repriced and undecided variants", async () => {
  const { full } = listing(3, 1);
  const [product] = full;
  const shared = projectProducts({
    products: [
      {
        ...product,
        variantRecords: product.variantRecords.map((variant, index) => ({
          ...variant,
          catalogVariantId: [product.catalogProductId, variantId, undefined][index],
        })),
      },
    ],
    revision: 1,
  });
  const page = {
    ...shared,
    products: shared.products.map((card) => ({
      ...card,
      detail: {
        ...card.detail,
        variants: card.detail.variants.map((variant) => ({ ...variant, originalPriceMinor: 200 })),
      },
    })),
  };
  const priced = await readPrices(page, false);
  const [own, undecided, unlinked] = priced.products[0]?.detail.variants ?? [];
  expect(own).toMatchObject({ customerPrice: { netMinor: 80 }, priceMinor: 97 });
  expect(own).not.toHaveProperty("originalPriceMinor");
  expect(undecided).toMatchObject({
    priceMinor: 0,
    priceTiers: [],
    priceUnavailableReason: "missing-price",
  });
  expect(undecided).not.toHaveProperty("originalPriceMinor");
  expect(unlinked).toBe(page.products[0]?.detail.variants[2]);
  expect(priced.products[0]).toMatchObject({
    priceMinor: 0,
    variantSummary: { minGrossPriceMinor: null },
  });
});

it.each([
  [120, 3],
  [10, 1],
] as const)(
  "prices all three listing cards with %i variants each in %i reads",
  async (count, reads) => {
    const { full, page } = listing(count);
    const size = Math.floor(200 / count);
    readProducts.mockImplementation(async ({ offset = 0 }) =>
      projectProducts({
        products: full.slice(offset, offset + size),
        productsNextOffset: offset + size < full.length ? offset + size : undefined,
        revision: 1,
      }),
    );
    const priced = await readPrices(page, false);
    expect(priced.products.map((card) => card.priceMinor)).toEqual([97, 97, 97]);
    expect(readProducts).toHaveBeenCalledTimes(reads);
    expect(page.products.map((card) => card.priceMinor)).toEqual([121, 121, 121]);
  },
);

it.each(["failed", "repeated", "missing"])(
  "keeps customer prices for covered cards on a %s continuation",
  async (reason) => {
    const { full, page } = listing(120);
    readProducts.mockResolvedValueOnce(
      projectProducts({ products: full.slice(0, 1), productsNextOffset: 1, revision: 1 }),
    );
    if (reason === "failed") {
      readProducts.mockRejectedValueOnce(new Error("unavailable"));
    } else {
      readProducts.mockResolvedValueOnce(
        projectProducts({
          products: full.slice(1, 2),
          productsNextOffset: reason === "repeated" ? 1 : undefined,
          revision: 1,
        }),
      );
    }
    const priced = await readPrices(page, false);
    expect(priced.products.map((card) => card.priceMinor)).toEqual(
      reason === "failed" ? [97, 0, 0] : [97, 97, 0],
    );
    expect(readProducts).toHaveBeenCalledTimes(2);
    expect(page.products.map((card) => card.priceMinor)).toEqual([121, 121, 121]);
  },
);

/** An owner that answers only when told to, behind the shop's own shared reads. */
const slowOwner = (full: ReturnType<typeof listing>["full"]) => {
  clearSharedReads();
  const shared = createSharedReader<Page>();
  const release = Promise.withResolvers<null>();
  const firstAsked = Promise.withResolvers<null>();
  const secondAsked = Promise.withResolvers<null>();
  const load = rstest.fn<() => Promise<Page>>(async () => {
    await release.promise;
    return projectProducts({ products: full, revision: 1 });
  });
  readProducts.mockImplementation(async (query, fields) => {
    const records = shared(JSON.stringify([query, fields]), 60_000, load, { stale: true });
    (readProducts.mock.calls.length === 1 ? firstAsked : secondAsked).resolve(null);
    return await records;
  });
  return {
    firstAsked: firstAsked.promise,
    load,
    release: () => release.resolve(null),
    secondAsked: secondAsked.promise,
  };
};

const asksAsWarmUp = async (host: string, sent: Readonly<Record<string, string>>) => {
  const request = nextRequest(`http://${host}/cs`, { headers: { ...sent, host } });
  try {
    return await request.run(isWarmUpDue);
  } finally {
    await request.close();
  }
};

describe("the variant records a listing's prices wait for", () => {
  const signedIn = { cookie: "commerce-portal.session_token=fixture-only", origin: fixtureOrigin };
  const guest = { cookie: "", origin: fixtureOrigin };
  it("are read by the warm-up's visit of the landing, which does not wait, and serve the first customer", async () => {
    const { full, page } = listing(2);
    const owner = slowOwner(full);
    requestPortal.mockResolvedValue(guest);
    warmUpDue.mockResolvedValue(true);
    // The owner has not answered: a page that waited for it would never come.
    expect(await readShown(page)).toBe(page);
    expect(readProducts).not.toHaveBeenCalled();
    await warmVariantRecords(page);
    expect(portalRequest).not.toHaveBeenCalled();
    const settled = sharedReadsSettled();
    owner.release();
    await settled;
    expect(owner.load).toHaveBeenCalledTimes(1);

    requestPortal.mockResolvedValue(signedIn);
    const priced = await readShown(page);
    expect(priced.products.map((card) => card.priceMinor)).toEqual([97, 97, 97]);
    expect(portalRequest).toHaveBeenCalledTimes(1);
    expect(owner.load).toHaveBeenCalledTimes(1);
  });

  it("take four reads of the largest groups and no place in the renewal; the first customer reads the rest", async () => {
    clearSharedReads();
    // Every group fills an owner read alone.
    const { full, page } = listing(200, 16);
    const shared = createSharedReader<Page>();
    const loads: string[] = [];
    let generation = 1;
    const read = async (key: string, renewable: boolean, answered: () => Page) =>
      await shared(
        key,
        60_000,
        async () => {
          loads.push(key);
          return answered();
        },
        { generation, renewable, stale: true },
      );
    readProducts.mockImplementation(
      async ({ offset = 0 }, _fields, _fresh, { renewable = true } = {}) =>
        await read(`records ${offset}`, renewable, () =>
          projectProducts({
            products: full.slice(offset, offset + 1),
            productsNextOffset: offset + 1 < full.length ? offset + 1 : undefined,
            revision: 1,
          }),
        ),
    );
    // As many visited pages as one pass renews, all of them opened before the landing was warmed.
    const cards = Array.from({ length: 24 }, (_, index) => `cards ${index}`);
    await Promise.all(cards.map(async (key) => await read(key, true, () => page)));
    loads.length = 0;
    requestPortal.mockResolvedValue(guest);
    warmUpDue.mockResolvedValue(true);
    await warmVariantRecords(page);
    await sharedReadsSettled();
    expect(loads).toEqual(["records 0", "records 1", "records 2", "records 3"]);

    requestPortal.mockResolvedValue(signedIn);
    loads.length = 0;
    const priced = await readShown(page);
    expect(priced.products.map((card) => card.priceMinor)).toEqual(full.map(() => 97));
    expect(loads).toEqual(Array.from({ length: 12 }, (_, index) => `records ${index + 4}`));

    clearSharedReads();
    await Promise.all(cards.map(async (key) => await read(key, true, () => page)));
    await warmVariantRecords(page);
    await sharedReadsSettled();
    loads.length = 0;
    generation = 2;
    renewSharedReads(generation);
    await rstest.waitFor(() => expect(loads).toHaveLength(cards.length));
    await sharedReadsSettled();
    expect(loads.toSorted()).toEqual(cards.toSorted());
    clearSharedReads();
  });

  it("spend none of a customer's deadline once read early; unread, they can use it up before any price is asked", async () => {
    const { full, page } = listing(2);
    const owner = slowOwner(full);
    // The deadline passes while the owner still reads the records: the prices were never asked for.
    await expect(
      inOperation(async (operation) => {
        const pricing = withCustomerPrices(page, operation);
        await owner.firstAsked;
        operation.abort("deadline");
        owner.release();
        return await pricing;
      }),
    ).rejects.toBeInstanceOf(OperationError);
    expect(portalRequest).not.toHaveBeenCalled();
    // Read by now: the next customer's first owner question is the price itself.
    const priced = await readShown(page);
    expect(priced.products.map((card) => card.priceMinor)).toEqual([97, 97, 97]);
    expect(owner.load).toHaveBeenCalledTimes(1);
  });

  it("are joined by a price read that comes before the owner has answered", async () => {
    const { full, page } = listing(2);
    const owner = slowOwner(full);
    const started = startVariantRecords(page);
    await owner.firstAsked;
    const pricing = readShown(page);
    await owner.secondAsked;
    owner.release();
    const [priced] = await Promise.all([pricing, started]);
    expect(priced.products.map((card) => card.priceMinor)).toEqual([97, 97, 97]);
    expect(owner.load).toHaveBeenCalledTimes(1);
  });

  it("are read early only for the shop's own warm-up of an open shop, never for a visitor who names its agent", async () => {
    rstest.stubEnv("PORT", "4100");
    const uptime = rstest.spyOn(process, "uptime").mockReturnValue(10);
    const { host } = new URL(internalOrigin());
    const own = warmUpHeaders();
    const markHeader = Object.keys(own).find((name) => name !== "user-agent") ?? "";
    expect(host).toBe("127.0.0.1:4100");
    // Until the shop takes traffic nothing may hold it up.
    expect(await asksAsWarmUp(host, own)).toBe(false);
    markLandingAnswered();
    expect(await asksAsWarmUp(host, own)).toBe(false);
    uptime.mockReturnValue(READY_WITHOUT_SEARCH_S + 1);
    expect(await asksAsWarmUp(host, own)).toBe(true);
    const elsewhere = [
      "127.0.0.1:4101",
      "127.0.0.1",
      "127.0.0.1:41000",
      "localhost:4100",
      "shop.test",
    ];
    const answers = await Promise.all(
      elsewhere.map(async (other) => await asksAsWarmUp(other, own)),
    );
    expect(answers).toEqual(elsewhere.map(() => false));
    expect(await asksAsWarmUp(host, { "user-agent": WARM_UP_AGENT })).toBe(false);
    expect(await asksAsWarmUp(host, { ...own, [markHeader]: "" })).toBe(false);
    expect(await asksAsWarmUp(host, { ...own, [markHeader]: crypto.randomUUID() })).toBe(false);
    expect(await asksAsWarmUp(host, { ...own, "user-agent": "Mozilla/5.0" })).toBe(false);
  });

  it("are not read for an ordinary guest, nor where the company has no customer prices", async () => {
    const { page } = listing(2);
    requestPortal.mockResolvedValue(guest);
    expect(await readShown(page)).toBe(page);
    await warmVariantRecords(page);
    rstest.stubEnv("ONTOS_STOREFRONT_ERP_OFFERS", "");
    warmUpDue.mockResolvedValue(true);
    await warmVariantRecords(page);
    await startVariantRecords(page);
    expect(readProducts).not.toHaveBeenCalled();
  });

  it("leave a failed early read to the price read, which asks again", async () => {
    const { full, page } = listing(2);
    readProducts.mockRejectedValueOnce(new Error("unavailable"));
    await startVariantRecords(page);
    readProducts.mockResolvedValue(projectProducts({ products: full, revision: 1 }));
    const priced = await readShown(page);
    expect(priced.products.map((card) => card.priceMinor)).toEqual([97, 97, 97]);
    expect(readProducts).toHaveBeenCalledTimes(2);
  });
});

/** One product whose every variant is priced by the ERP, as the detail of a large screw group is. */
const largeProduct = (count: number) => {
  const ids = Array.from(
    { length: count },
    (_, index) => `${String(index).padStart(8, "0")}${productId.slice(8)}`,
  );
  return {
    ids,
    page: projectProducts({
      products: [
        {
          catalogProductId: productId,
          id: "large",
          slug: "large",
          variantRecords: ids.map((catalogVariantId) => ({
            catalogVariantId,
            grossPriceMinor: 121,
            id: catalogVariantId,
            priceMinor: 100,
          })),
          variantSummary: { count, minGrossPriceMinor: 121 },
          vatRate: 21,
        },
      ],
      revision: 1,
    }),
  };
};
const decodeAsked = Schema.decodeUnknownSync(
  Schema.Struct({ variants: Schema.Array(Schema.Struct({ variantId: Schema.String })) }),
);
const askedVariants = (request: Parameters<typeof portalRequest>) =>
  decodeAsked(request[3]).variants.map((variant) => variant.variantId);
const pricedAnswer = (variantIds: readonly string[]) =>
  Response.json({
    outcome: "PRICED",
    prices: variantIds.map((id) => ({ ...groupPrice, netAmount: "0.80", variantId: id })),
  });

const idsOf = (page: Page) => page.products.map(({ id, priceMinor }) => [id, priceMinor]);
/** Three linked groups with their variants: the first is the product page's own, the others are cards. */
const selection = () => {
  const { full } = listing(1);
  return {
    ids: full.map(({ catalogProductId }) => catalogProductId),
    page: projectProducts({ products: full, revision: 1 }),
  };
};
const own = (id: string) => ({ ...groupPrice, netAmount: "0.80", variantId: id });

describe("products that stand on their own", () => {
  it.each([...refusals.map(({ outcome }) => outcome), "unanswered"])(
    "shows only the card whose price is %s without an amount, in one question",
    async (outcome) => {
      const { ids, page } = selection();
      const refused = outcome === "unanswered" ? [] : [{ outcome, variantId: ids[1] }];
      answer([own(ids[0]), ...refused, { outcome: "NO_APPLICABLE_PRICE", variantId: ids[2] }]);
      const shown = await readShown(page);
      expect(idsOf(shown)).toEqual([
        ["group-1", 97],
        ["group-2", 0],
        ["group-3", 121],
      ]);
      // Neither the card, its variant nor its bounds still carry the public amount.
      expect(shown.products[1]).toMatchObject({
        detail: {
          priceTiers: [],
          variants: [{ priceMinor: 0, priceTiers: [], priceUnavailableReason: "missing-price" }],
        },
        priceUnavailableReason: "missing-price",
        variantSummary: { minGrossPriceMinor: null },
      });
      expect(shown.products[1]?.variantSummary).not.toHaveProperty("minNetPriceMinor");
      expect(portalRequest).toHaveBeenCalledTimes(1);
    },
  );

  it("shows the product itself without an amount when its own price is undecided, and keeps the cards", async () => {
    const { ids, page } = selection();
    answer([{ ...refusals[0], variantId: ids[0] }, own(ids[1]), own(ids[2])]);
    expect(idsOf(await readShown(page))).toEqual([
      ["group-1", 0],
      ["group-2", 97],
      ["group-3", 97],
    ]);
  });

  it("shows cards whose variants could not be read without an amount", async () => {
    const { ids, page } = selection();
    const cards = listing(1).page;
    answer([own(ids[0])]);
    readProducts.mockRejectedValueOnce(new Error("unavailable"));
    const mixed = { ...page, products: [page.products[0], ...cards.products.slice(1)] };
    expect(idsOf(await readShown(mixed))).toEqual([
      ["group-1", 97],
      ["group-2", 0],
      ["group-3", 0],
    ]);
  });

  it.each(["rejected", "HTTP 500"])(
    "keeps the product when a later page with only cards is %s",
    async (failure) => {
      const { page: large } = largeProduct(500);
      const { page: cards } = selection();
      portalRequest.mockImplementation(async (...request) => {
        const variants = askedVariants(request);
        if (variants.length === 500) {
          return pricedAnswer(variants);
        }
        if (failure === "rejected") {
          throw new Error("connection lost");
        }
        return Response.json({ code: "INTERNAL_ERROR" }, { status: 500 });
      });
      const page = { ...large, products: [...large.products, ...cards.products] };
      expect(idsOf(await readShown(page))).toEqual([
        ["large", 97],
        ["group-1", 0],
        ["group-2", 0],
        ["group-3", 0],
      ]);
    },
  );

  it("shows no amount when the whole read fails", async () => {
    const { page } = selection();
    portalRequest.mockRejectedValue(new Error("connection lost"));
    expect(idsOf(await readShown(page)).map(([, price]) => price)).toEqual([0, 0, 0]);
  });

  it.each([401, 403])("keeps the public prices of a session refused with %s", async (status) => {
    const { page } = selection();
    portalRequest.mockResolvedValue(Response.json({ code: "STOREFRONT_FORBIDDEN" }, { status }));
    const shown = await readShown(page);
    expect(shown.products).toBe(page.products);
    expect(shown.sessionRefused).toBe(true);
  });

  it("keeps the decided variants of a group whose sibling is undecided, but no lowest price", async () => {
    const { ids, page } = largeProduct(3);
    answer([own(ids[0]), { ...refusals[0], variantId: ids[1] }, own(ids[2])]);
    const {
      products: [shown],
    } = await readShown(page);
    expect(shown?.priceMinor).toBe(0);
    expect(shown?.detail.variants.map(({ priceMinor }) => priceMinor)).toEqual([97, 0, 97]);
  });

  it("keeps every public card of a guest without asking", async () => {
    requestPortal.mockResolvedValue({ cookie: "", origin: fixtureOrigin });
    const { page } = listing(1);
    expect(await readShown(page)).toBe(page);
    expect(portalRequest).not.toHaveBeenCalled();
  });
});

const groupUnitId = (group: number, index: number) =>
  `${group}${String(index).padStart(7, "0")}${productId.slice(8)}`;
const priceEveryUnit = () => {
  portalRequest.mockImplementation(async (...request) => pricedAnswer(askedVariants(request)));
};
const askedUnits = () => portalRequest.mock.calls.flatMap(askedVariants);

describe("a search hit that stands for one variant of a large group", () => {
  const SIZE = 350;
  const groups = [1, 2].map((group) => ({
    catalogProductId: groupUnitId(group, 9999),
    id: `group-${group}`,
    slug: `group-${group}`,
    variantSummary: { count: SIZE, minGrossPriceMinor: 121 },
    vatRate: 21,
  }));
  const recordsOf = (group: number) =>
    Array.from({ length: SIZE }, (_, index) => ({
      catalogVariantId: groupUnitId(group, index),
      grossPriceMinor: 121,
      id: `v-${group}-${index}`,
      name: `M${index}`,
      priceMinor: 100,
      sku: `S-${group}-${index}`,
    }));
  const single = {
    kind: "single",
    variant: {
      availability: "IN_STOCK",
      currency: "CZK",
      grossPriceMinor: 121,
      id: "v-1-7",
      name: "M7",
      priceMinor: 100,
      sku: "S-1-7",
      stockOnHand: 5,
      unit: "ks",
    },
  };
  /** The first hit names one variant; the second is the whole group. */
  const hits = () =>
    projectProducts({
      products: [
        { ...groups[0], searchMatch: single },
        { ...groups[1], searchMatch: { kind: "product" } },
      ],
      revision: 1,
    });
  /** As the owner answers a full read: the asked products, and with `variantIds` only those variants. */
  const ownerRead = async ({ productIds = [], variantIds }: Parameters<typeof catalogRead>[0]) =>
    projectProducts({
      products: groups.flatMap((product, index) =>
        productIds.includes(product.id)
          ? [
              {
                ...product,
                variantRecords: recordsOf(index + 1).filter(
                  ({ id }) => variantIds?.includes(id) ?? true,
                ),
              },
            ]
          : [],
      ),
      revision: 1,
    });
  it("reads and prices that one variant alone, and every variant of a group shown as a whole", async () => {
    readProducts.mockImplementation(ownerRead);
    priceEveryUnit();
    const priced = await readHits(hits());
    expect(readProducts.mock.calls.map(([query]) => query)).toEqual([
      { offset: 0, pageSize: 1, productIds: ["group-2"] },
      { pageSize: 1, productIds: ["group-1"], variantIds: ["v-1-7"] },
    ]);
    // Before: 700 variants in two price pages.
    expect(askedUnits()).toHaveLength(1 + SIZE);
    expect(askedUnits().filter((id) => id.startsWith("1"))).toEqual([groupUnitId(1, 7)]);
    expect(portalRequest).toHaveBeenCalledTimes(1);
    const [hit, group] = priced.products;
    expect(hit?.searchMatch).toMatchObject({
      kind: "single",
      variant: { id: "v-1-7", priceExcludingVatMinor: 80, priceMinor: 97 },
    });
    expect(hit?.customerPrice).toMatchObject({ catalogVariantId: groupUnitId(1, 7), netMinor: 80 });
    expect(hit?.variantSummary.count).toBe(SIZE);
    expect(group?.priceMinor).toBe(97);
  });

  it("gives a category's group card no variant's own price beside the group's lowest one", async () => {
    readProducts.mockImplementation(ownerRead);
    priceEveryUnit();
    const priced = await readShown(hits());
    const [hit] = priced.products;
    expect(hit?.priceMinor).toBe(97);
    expect(hit).not.toHaveProperty("customerPrice");
  });

  it("shows no amount, never the public one, when that variant is undecided or no longer sold", async () => {
    readProducts.mockImplementation(ownerRead);
    portalRequest.mockImplementation(async (...request) =>
      Response.json({
        outcome: "PRICED",
        prices: askedVariants(request).map((id) => ({
          outcome: "PRICING_CONFLICT",
          variantId: id,
        })),
      }),
    );
    const undecided = await readHits(hits());
    readProducts.mockImplementation(async (query) => {
      const page = await ownerRead(query);
      return query.variantIds === undefined ? page : { ...page, products: [] };
    });
    priceEveryUnit();
    const gone = await readHits(hits());
    for (const { products } of [undecided, gone]) {
      expect(products[0]?.searchMatch).toMatchObject({
        variant: { priceMinor: 0, priceUnavailableReason: "missing-price" },
      });
    }
    expect(gone.products[1]?.priceMinor).toBe(97);
  });

  it("keeps the other hits' prices when one of the two reads fails", async () => {
    readProducts.mockImplementation(async (query) => {
      if (query.variantIds === undefined) {
        throw new Error("unavailable");
      }
      return await ownerRead(query);
    });
    priceEveryUnit();
    const { products } = await readHits(hits());
    expect(products[0]?.searchMatch).toMatchObject({ variant: { priceMinor: 97 } });
    expect(products[1]).toMatchObject({ priceMinor: 0, priceUnavailableReason: "missing-price" });
  });

  it("is priced as its whole group wherever it is shown as one, as in a category filtered by a word", async () => {
    readProducts.mockImplementation(ownerRead);
    // A sibling of the matched variant is cheaper for this customer.
    portalRequest.mockImplementation(async (...request) =>
      Response.json({
        outcome: "PRICED",
        prices: askedVariants(request).map((id) => ({
          ...own(id),
          netAmount: id === groupUnitId(1, 8) ? "0.10" : "0.80",
        })),
      }),
    );
    const cheaper = await readShown(hits());
    expect(readProducts.mock.calls.map(([query]) => query)).toEqual([
      { offset: 0, pageSize: 2, productIds: ["group-1", "group-2"] },
    ]);
    expect(cheaper.products[0]?.priceMinor).toBe(12);
    // A sibling nobody could decide leaves the group without a lowest price.
    portalRequest.mockImplementation(async (...request) =>
      Response.json({
        outcome: "PRICED",
        prices: askedVariants(request).map((id) =>
          id === groupUnitId(1, 8) ? { outcome: "PRICING_CONFLICT", variantId: id } : own(id),
        ),
      }),
    );
    const undecided = await readShown(hits());
    expect(undecided.products[0]).toMatchObject({
      priceMinor: 0,
      priceUnavailableReason: "missing-price",
    });
  });
});

it("asks the prices of a 350-variant product in one question", async () => {
  const { ids, page } = largeProduct(350);
  portalRequest.mockImplementation(async (...request) => pricedAnswer(askedVariants(request)));
  await readPrices(page, true);
  expect(portalRequest.mock.calls.map(askedVariants)).toEqual([ids]);
});

it("asks for the pages of 1750 variants together, not one after another", async () => {
  const { ids, page } = largeProduct(1750);
  // No page is answered before all four are asked: a sequential read would never finish.
  const allAsked = Promise.withResolvers<null>();
  portalRequest.mockImplementation(async (...request) => {
    if (portalRequest.mock.calls.length === 4) {
      allAsked.resolve(null);
    }
    await allAsked.promise;
    return pricedAnswer(askedVariants(request));
  });
  const priced = await readPrices(page, true);
  expect(portalRequest).toHaveBeenCalledTimes(4);
  expect(portalRequest.mock.calls.flatMap(askedVariants)).toEqual(ids);
  expect(new Set(priced.products[0]?.detail.variants.map((variant) => variant.priceMinor))).toEqual(
    new Set([97]),
  );
});

it("refuses a charge when an earlier page failed, even if a later page no longer admits the session", async () => {
  const { ids, page } = largeProduct(1250);
  portalRequest.mockImplementation(async (...request) => {
    const variants = askedVariants(request);
    if (variants[0] === ids[500]) {
      return Response.json({ code: "INTERNAL_ERROR" }, { status: 500 });
    }
    return variants[0] === ids[1000]
      ? Response.json({ code: "STOREFRONT_FORBIDDEN" }, { status: 403 })
      : pricedAnswer(variants);
  });
  await expect(readPrices(page, true)).rejects.toThrow("HTTP 500");
});

it.each([
  ["lost connection", false],
  ["HTTP 504", false],
  ["HTTP 403", false],
  ["lost connection", true],
  ["HTTP 504", true],
] as const)(
  "stops the pages after a failed one before it answers (%s, charged: %s)",
  async (failure, charged) => {
    const { ids, page } = largeProduct(2250);
    let live = 0;
    portalRequest.mockImplementation(async (...request) => {
      const variants = askedVariants(request);
      if (variants[0] === ids[0]) {
        return pricedAnswer(variants);
      }
      if (variants[0] === ids[500]) {
        if (failure === "lost connection") {
          throw new Error(failure);
        }
        return Response.json({ code: "REFUSED" }, { status: Number(failure.slice(5)) });
      }
      // These pages answer only to the end of their own lifetime: waiting for them would never finish.
      const stopped = Promise.withResolvers<Response>();
      request[5]?.operation?.signal.addEventListener("abort", () => {
        live -= 1;
        stopped.reject(new Error("stopped"));
      });
      live += 1;
      return await stopped.promise;
    });
    await inOperation(async (operation) => {
      const read = withCustomerPrices(page, operation, charged);
      if (charged) {
        await expect(read).rejects.toThrow(failure);
      } else {
        const shown = await read;
        const variants = shown.products[0]?.detail.variants;
        const priced = variants?.filter(({ priceMinor }) => priceMinor === 97);
        expect(priced).toHaveLength(failure === "HTTP 403" ? 0 : 500);
        expect(shown.sessionRefused).toBe(failure === "HTTP 403" ? true : undefined);
      }
      expect(live).toBe(0);
      // Only the prices' own lifetime ended, never the request's.
      expect(operation.signal.aborted).toBe(false);
      return page;
    });
    expect(portalRequest).toHaveBeenCalledTimes(4);
  },
);

it.each([
  ["CUSTOMER_DATA_UNAVAILABLE", 503, false, 0, 3],
  ["CUSTOMER_DATA_UNAVAILABLE", 503, true, 0, 2],
  ["CUSTOMER_DATA_UNAVAILABLE", 503, false, 1000, 2],
  ["OWNER_SERVICE_TIMEOUT", 504, false, 0, 2],
  ["INTERNAL_ERROR", 503, false, 0, 2],
] as const)(
  "asks a refused page again only where it can still help (%s %i, charged: %s, after %i ms)",
  async (code, status, charged, afterMs, questions) => {
    const { ids, page } = largeProduct(750);
    const now = rstest.spyOn(performance, "now");
    let refused = false;
    portalRequest.mockImplementation(async (...request) => {
      const variants = askedVariants(request);
      if (variants[0] !== ids[0] || refused) {
        return pricedAnswer(variants);
      }
      refused = true;
      const at = performance.now() + afterMs;
      now.mockImplementation(() => at);
      return Response.json({ code }, { status });
    });
    try {
      const read = readPrices(page, charged);
      if (charged) {
        await expect(read).rejects.toThrow(code);
      } else {
        const { products } = await read;
        const priced = products[0]?.detail.variants.filter(({ priceMinor }) => priceMinor === 97);
        expect(priced).toHaveLength(questions === 3 ? 750 : 0);
      }
    } finally {
      now.mockRestore();
    }
    expect(portalRequest).toHaveBeenCalledTimes(questions);
  },
);

it("keeps the pages before a failed one and asks no later round", async () => {
  const { ids, page } = largeProduct(2250);
  portalRequest.mockImplementation(async (...request) => {
    const variants = askedVariants(request);
    return variants[0] === ids[500]
      ? Response.json({ code: "OWNER_SERVICE_TIMEOUT" }, { status: 504 })
      : pricedAnswer(variants);
  });
  const priced = await readPrices(page, false);
  expect(portalRequest).toHaveBeenCalledTimes(4);
  expect(
    priced.products[0]?.detail.variants.filter((variant) => variant.priceMinor === 97),
  ).toHaveLength(500);
  expect(
    priced.products[0]?.detail.variants.filter((variant) => variant.priceMinor === 121),
  ).toEqual([]);
  expect(logError).toHaveBeenCalledTimes(1);
});

describe("customer catalogue price refusals at the charge boundary", () => {
  const expectChargeRefused = async () => {
    const page = sharedPage();
    await expect(readPrices(page, true)).rejects.toBeInstanceOf(Error);
    expect(portalRequest).toHaveBeenCalledTimes(1);
    expect(portalRequest.mock.calls[0]?.[3]).toMatchObject({
      marketId: "cz",
      variants: [{ productId, variantId }],
    });
    expect(logError).not.toHaveBeenCalled();
    expect(page.products).toHaveLength(1);
    expect(page.products[0]?.customerPrice).toBeUndefined();
    expect(page.products[0]?.priceMinor).toBe(121);
  };

  it.each(refusals)(
    "refuses a charge for $outcome instead of using shared prices",
    async (refusal) => {
      answer([refusal]);
      await expectChargeRefused();
    },
  );

  it.each(refusals)("shows no amount for $outcome outside a charge", async (refusal) => {
    answer([refusal]);
    const shown = await readPrices(sharedPage(), false);
    expect(shown.products[0]).toMatchObject({
      detail: { priceTiers: [] },
      priceMinor: 0,
      priceUnavailableReason: "missing-price",
    });
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("refuses a charge for a price the owner did not answer", async () => {
    answer([]);
    await expectChargeRefused();
  });

  it("does not let an otherwise priced variant hide a later terminal refusal", async () => {
    answer([noGroupPrice, refusals[0]]);
    await expectChargeRefused();
  });

  it.each([noGroupPrice, { outcome: "NO_APPLICABLE_PRICE", variantId }])(
    "preserves the existing shared policy for $outcome without a Price Group, not a conflict",
    async (price) => {
      answer([price]);
      const page = sharedPage();
      await expect(readPrices(page, true)).resolves.toBe(page);
      expect(logError).not.toHaveBeenCalled();
    },
  );

  it("asks one page of the customer's prices in the configured Market, currency and unit", async () => {
    answer([groupPrice]);
    await readPrices(sharedPage(), true);
    expect(portalRequest).toHaveBeenCalledWith(
      "prices",
      fixtureOrigin,
      "commerce-portal.session_token=fixture-only",
      {
        currencyCode: "CZK",
        marketId: "cz",
        unit: { quantity: "1", unitId },
        variants: [{ productId, variantId }],
      },
      undefined,
      expect.anything(),
    );
  });

  it("discounts eligible group prices after list selection and sends the original list price separately", async () => {
    portalRequest.mockResolvedValue(
      Response.json({
        dealerDiscountBps: 1000,
        outcome: "PRICED",
        prices: [{ ...groupPrice, netAmount: "2.85" }],
      }),
    );
    const page = await readPrices(sharedPage({ discountsExcluded: false }), true);
    const line = { productId: "fixture-product" };
    expect(page.products[0]?.customerPrice?.netMinor).toBe(257);
    expect(groupPriceClaimOf(page, line)?.netMinor).toBe(285);
    expect(dealerDiscountOf(page, line)).toBe(1000);
  });

  it("keeps quantity breaks when discounting the public schedule and does not fabricate a group", async () => {
    portalRequest.mockResolvedValue(
      Response.json({ dealerDiscountBps: 1250, outcome: "PRICED", prices: [noGroupPrice] }),
    );
    const shared = sharedPage({ discountsExcluded: false });
    shared.products[0]?.detail.priceTiers.push({
      minimumQuantity: 5,
      priceExcludingVatMinor: 80,
      priceMinor: 97,
    });
    const page = await readPrices(shared, true);
    expect(page.products[0]?.detail.priceTiers.map((tier) => tier.priceExcludingVatMinor)).toEqual([
      88, 70,
    ]);
    expect(groupPriceClaimOf(page, { productId: "fixture-product" })).toBeUndefined();
    expect(shared.products[0]?.detail.priceTiers[1]?.priceExcludingVatMinor).toBe(80);
  });

  it("excludes AKROS metal from dealer discounts without removing its quantity breaks", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    portalRequest.mockResolvedValue(
      Response.json({ dealerDiscountBps: 1000, outcome: "PRICED", prices: [noGroupPrice] }),
    );
    const page = sharedPage({ discountsExcluded: false }, "31001");
    page.products[0]?.detail.priceTiers.push({
      minimumQuantity: 5,
      priceExcludingVatMinor: 80,
      priceMinor: 97,
    });
    const priced = await readPrices(page, true);
    expect(dealerDiscountOf(priced, { productId: "fixture-product" })).toBeUndefined();
    expect(
      priced.products[0]?.detail.priceTiers.map((tier) => tier.priceExcludingVatMinor),
    ).toEqual([100, 80]);
  });

  it.each([true, undefined])(
    "does not discount cards excluded or not yet confirmed: %s",
    async (excluded) => {
      portalRequest.mockResolvedValue(
        Response.json({ dealerDiscountBps: 1000, outcome: "PRICED", prices: [noGroupPrice] }),
      );
      const page = await readPrices(
        sharedPage(excluded === undefined ? {} : { discountsExcluded: excluded }),
        true,
      );
      expect(page.products[0]?.customerPrice).toBeUndefined();
    },
  );

  it("keeps an own-group price without mutating the shared page", async () => {
    answer([groupPrice]);
    const page = sharedPage();
    const priced = await readPrices(page, true);
    expect(priced.products[0]?.customerPrice).toMatchObject({
      basePriceMinor: 121,
      catalogVariantId: variantId,
      netMinor: 100,
      priceGroupId: groupId,
    });
    expect(page.products[0]?.customerPrice).toBeUndefined();
    expect(logError).not.toHaveBeenCalled();
  });

  it("refuses a charge for an own-group price with more than two decimals instead of rounding it or using the shared price", async () => {
    answer([{ ...groupPrice, netAmount: "0.364000000" }]);
    await expectChargeRefused();
  });

  it("keeps an exact own-group price with trailing zeros", async () => {
    answer([{ ...groupPrice, netAmount: "17.090000000" }]);
    const priced = await readPrices(sharedPage(), true);
    expect(priced.products[0]?.customerPrice).toMatchObject({
      netMinor: 1709,
      priceGroupId: groupId,
    });
  });

  it("refuses a charge for a page the edge did not price", async () => {
    rstest
      .mocked(portalRequest)
      .mockResolvedValue(Response.json({ outcome: "CURRENCY_NOT_CURRENT" }));
    await expectChargeRefused();
  });

  it("leaves a guest at the shared price without reading customer prices", async () => {
    rstest.mocked(requestPortal).mockResolvedValue({ cookie: null, origin: fixtureOrigin });
    const page = sharedPage();
    await expect(readPrices(page, true)).resolves.toBe(page);
    expect(portalRequest).not.toHaveBeenCalled();
  });
});

// Class 3 price, ordered quantity and net line total of five ABRA order rows of one class 3, 45 % firm.
it.each([
  ["1.26", 50, 3465],
  ["5.32", 20, 5852],
  ["1.58", 2, 174],
  ["0.19", 1350, 14_108],
  ["2.33", 200, 25_630],
  // The first client's own check: 1,05 Kč less 45 % is 57,75 Kč for 100 pieces.
  ["1.05", 100, 5775],
])(
  "charges a company ABRA's own total: class 3 at %s CZK x %i less 45 %%",
  async (netAmount, quantity, total) => {
    const line = { productId: "fixture-product" };
    const read = async (discountsExcluded: boolean) => {
      portalRequest.mockResolvedValue(
        Response.json({
          dealerDiscountBps: 4500,
          outcome: "PRICED",
          prices: [{ ...groupPrice, netAmount }],
        }),
      );
      return await readPrices(sharedPage({ discountsExcluded }), true);
    };
    const page = await read(false);
    const list = groupPriceClaimOf(page, line)?.netMinor ?? 0;
    expect(discountedNetMinor(list, dealerDiscountOf(page, line) ?? 0, quantity)).toBe(total);
    // An excluded card keeps the whole class price.
    const excluded = await read(true);
    expect(excluded.products[0]?.customerPrice?.netMinor).toBe(list);
    expect(dealerDiscountOf(excluded, line)).toBeUndefined();
  },
);

const cookieFor = (session: string) => `commerce-portal.session_token=fixture-${session}`;

const publicPage = () => {
  const page = sharedPage();
  page.products[0]?.detail.priceTiers.push({
    minimumQuantity: 5,
    priceExcludingVatMinor: 50,
    priceMinor: 61,
  });
  return page;
};

// Synthetic assignments exercise session routing, not the CMS crosswalk or the source of the public price.
describe("CEN-01: one fixture SKU at one unit", () => {
  const assignments = [
    { grossMinor: 97, netAmount: "0.80", netMinor: 80, priceGroupId: groupId, session: "lime" },
    {
      grossMinor: 121,
      netAmount: "1.00",
      netMinor: 100,
      priceGroupId: "77777777-7777-4777-8777-777777777777",
      session: "plum",
    },
    {
      grossMinor: 145,
      netAmount: "1.20",
      netMinor: 120,
      priceGroupId: "88888888-8888-4888-8888-888888888888",
      session: "sand",
    },
  ];
  const line = { productId: "fixture-product" };
  beforeEach(() => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    portalRequest.mockImplementation(async (_route, _origin, cookie) => {
      const assignment = assignments.find(({ session }) => cookieFor(session) === cookie);
      if (assignment === undefined) {
        return new Response(null, { status: 401 });
      }
      const { netAmount, priceGroupId } = assignment;
      return Response.json({
        outcome: "PRICED",
        prices: [{ ...noGroupPrice, netAmount, priceGroupId }],
      });
    });
  });

  it.each(assignments)(
    "keeps the group and amount assigned to $session",
    async ({ grossMinor, netMinor, priceGroupId, session }) => {
      const cookie = cookieFor(session);
      requestPortal.mockResolvedValue({ cookie, origin: fixtureOrigin });
      const shared = publicPage();
      const priced = await readPrices(shared, false);
      expect(portalRequest).toHaveBeenCalledExactlyOnceWith(
        "prices",
        fixtureOrigin,
        cookie,
        {
          currencyCode: noGroupPrice.currencyCode,
          marketId: "cz",
          unit: { quantity: "1", unitId },
          variants: [{ productId, variantId }],
        },
        undefined,
        expect.anything(),
      );
      expect(groupPriceClaimOf(priced, line)).toEqual({
        catalogVariantId: variantId,
        netMinor,
        priceGroupId,
      });
      expect(priced.products[0]).toMatchObject({
        detail: {
          priceTiers: [
            { minimumQuantity: 1, priceExcludingVatMinor: netMinor, priceMinor: grossMinor },
          ],
        },
        priceMinor: grossMinor,
      });
      expect(shared.products[0]?.customerPrice).toBeUndefined();
    },
  );

  it("logout restores the first public price, not a group or a later quantity break", async () => {
    const shared = publicPage();
    const readAs = (cookie: string | null) => {
      requestPortal.mockResolvedValue({ cookie, origin: fixtureOrigin });
      return readPrices(shared, false);
    };
    const lime = await readAs(cookieFor("lime"));
    const sand = await readAs(cookieFor("sand"));
    expect(lime.products[0]?.priceMinor).toBe(97);
    expect(sand.products[0]?.priceMinor).toBe(145);
    const guest = await readAs(null);
    expect(portalRequest).toHaveBeenCalledTimes(2);
    expect(guest.products[0]?.customerPrice).toBeUndefined();
    expect(guest.products[0]?.priceMinor).toBe(121);
    expect(guest.products[0]?.detail.priceTiers[0]).toMatchObject({
      minimumQuantity: 1,
      priceExcludingVatMinor: 100,
      priceMinor: 121,
    });
  });
});
