import { getBrandId } from "@/brand/market-policy";
import type { readProducts as catalogRead } from "./catalog-server";
import "server-only";
import { requestChannel } from "./channel";
import { currencyOf } from "@app/merchandise-storefront-contracts/market-offers";
import {
  dealerDiscountAllowed,
  discountedNetMinor,
  grossUnitPriceMinor,
} from "@app/merchandise-storefront-contracts/merchandise-model";
import { exactHundredthsOf } from "@app/pricing-contracts/domain/exact-decimal";
// The signed-in customer's own Price Group prices of the products imported or linked through the ERP connector Symmy
// (a product or variant carrying `catalogVariantId`). Merchandise holds only the no-group price every shopper sees;
// the customer's group price is in Pricing, which names a customer only for Commerce's portal. So the price is read
// per request through the portal route `/catalog-page-prices` with the visitor's own portal session (the same governed
// read the ERP section used), and laid over a copy of the shared catalogue answer, never into it. A guest (no portal
// session) makes no call. The prices are those of the Price key Symmy imports under (`ONTOS_STOREFRONT_ERP_OFFERS` of
// this storefront's company); a company without an entry has no group prices.
import { isOperationError, OWNER_WORK_LIMIT } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Console, Option, Result, Schema, Struct } from "effect";
import { portalCookie, portalRequest, requestPortal } from "./account";
import type { ProductPage } from "./catalog-projection";
import type {
  CatalogCustomerPrice,
  CatalogProduct,
  CatalogProductVariant,
  CatalogSearchVariantOffer,
} from "./catalog-types";
import { getConfig } from "./config";
import { storefrontRuntime } from "./runtime";

export interface CustomerPriceAccountPort {
  readonly portalRequest: typeof portalRequest;
  readonly requestPortal: typeof requestPortal;
}

/** What a storefront order line sends merchandise for a unit priced at the customer's group price. */
export interface CustomerGroupPriceClaim {
  readonly catalogVariantId: string;
  readonly netMinor: number;
  readonly priceGroupId: string;
}

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;
/** Pricing answers at most 500 variants per page. */
const PAGE = 500;

/** The Price key scope of this company's ERP prices: Channel, Commerce Market, currency and Unit basis. */
const priceScopeSchema = Schema.Struct({
  channelId: Schema.Literals(["B2C", "B2B"]),
  currencyCode: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u)),
  marketId: Schema.String.check(Schema.isMinLength(1)),
  unitId: Schema.String.check(Schema.isPattern(UUID)),
  unitQuantity: Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u)),
});
type PriceScope = typeof priceScopeSchema.Type;
const isPriceScope = Schema.is(priceScopeSchema);
// Only the matching company's entry must be a scope; other entries are not this storefront's configuration.
const scopeEntriesSchema = Schema.Union([
  Schema.Record(Schema.String, Schema.Unknown),
  Schema.Array(Schema.Unknown),
  Schema.String,
  Schema.Number,
  Schema.Boolean,
]);

const scopes = new Map<string, PriceScope | undefined>();
/** This company's entry of the JSON object keyed by Legal Entity id; a malformed entry fails loudly. */
const priceScope = (VARIABLE: string): PriceScope | undefined => {
  const raw = process.env[VARIABLE]?.trim() ?? "";
  if (scopes.has(raw)) {
    return scopes.get(raw);
  }
  let entry: unknown;
  if (raw !== "") {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null) {
      throw new TypeError("Cannot convert undefined or null to object");
    }
    const decoded = Schema.decodeUnknownResult(scopeEntriesSchema)(parsed);
    if (Result.isFailure(decoded)) {
      throw decoded.failure;
    }
    entry = Object.entries(decoded.success).find(
      ([key]) => key.toLowerCase() === getConfig().legalEntityId.toLowerCase(),
    )?.[1];
  }
  let scope: PriceScope | undefined;
  if (entry !== undefined) {
    if (!isPriceScope(entry)) {
      throw new Error(
        `${VARIABLE} of this company needs channelId, marketId, currencyCode, unitId and unitQuantity`,
      );
    }
    const { channelId, currencyCode, marketId, unitId, unitQuantity } = entry;
    scope = { channelId, currencyCode, marketId, unitId, unitQuantity };
  }
  scopes.set(raw, scope);
  return scope;
};

/** The gross unit price shown next to the net one (net first: the order is charged the net). */
const grossOf = grossUnitPriceMinor;

// Every customer of this storefront belongs to its one Tenant: learned from the first admitted account.

// Use Pricing's tags, but read only the fields this storefront needs. An unrecognized item must
// not invalidate the other prices on the page, and an owner's terminal refusal must still fail a charge.
/** The edge's answer to a page of the customer's prices (`portal-account.prices`). */
const priceAnswerSchema = Schema.Union([
  Schema.Struct({
    dealerDiscountBps: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 0 })),
    ),
    outcome: Schema.Literal("PRICED"),
    prices: Schema.Array(
      Schema.Union([
        Schema.Struct({
          currencyCode: Schema.String,
          netAmount: Schema.String,
          outcome: Schema.Literal("PRICE_FOUND"),
          priceGroupId: Schema.optionalKey(Schema.String),
          variantId: Schema.String,
        }),
        Schema.Struct({
          outcome: Schema.Literals([
            "NO_APPLICABLE_PRICE",
            "PRICING_CONFIGURATION_ERROR",
            "PRICING_CONFLICT",
            "PRICING_INDETERMINATE",
          ]),
          variantId: Schema.String,
        }),
      ]),
    ),
  }),
  Schema.Struct({ outcome: Schema.Literal("CURRENCY_NOT_CURRENT") }),
]);
const decodePriceAnswer = Schema.decodeUnknownOption(priceAnswerSchema);
type PricedVariant = Extract<
  typeof priceAnswerSchema.Type,
  { outcome: "PRICED" }
>["prices"][number];

interface CatalogRefs {
  readonly catalogProductId: string;
  readonly catalogVariantId: string;
}

/** The Symmy-linked units of a page: a product without variants by its own ids, a variant under its product's. */
const refsOf = (products: readonly CatalogProduct[]): CatalogRefs[] => {
  const refs = new Map<string, CatalogRefs>();
  for (const product of products) {
    const { catalogProductId } = product;
    if (catalogProductId === undefined) {
      continue;
    }
    if (product.variantSummary.count === 0 && product.detail.variants.length === 0) {
      if (product.catalogVariantId !== undefined) {
        refs.set(product.catalogVariantId, {
          catalogProductId,
          catalogVariantId: product.catalogVariantId,
        });
      }
    } else {
      for (const variant of product.detail.variants) {
        if (variant.catalogVariantId !== undefined) {
          refs.set(variant.catalogVariantId, {
            catalogProductId,
            catalogVariantId: variant.catalogVariantId,
          });
        }
      }
    }
  }
  return [...refs.values()];
};

/** Each variant on its own: an unknown or refused one never masks a sibling price. */
const collectGroupPrice = (
  price: PricedVariant,
  expectedCurrency: string,
  found: Map<string, CustomerGroupPriceClaim>,
  fail: (reason: string) => void,
): void => {
  if (price.outcome !== "PRICE_FOUND") {
    // Business absence is not a broken assignment or conflicting owner state.
    if (price.outcome !== "NO_APPLICABLE_PRICE") {
      fail(`${price.outcome} for ${price.variantId}`);
    }
    return;
  }
  const { currencyCode, netAmount, priceGroupId, variantId } = price;
  // Only the customer's own Price Group is a personal price; the no-group Price is the shared one.
  if (priceGroupId === undefined || currencyCode !== expectedCurrency) {
    return;
  }
  const netMinor = exactHundredthsOf(netAmount);
  if (netMinor === undefined) {
    // The shop sells in whole haléře: a group price with more decimals is never rounded, nor replaced by the shared one.
    fail(`PRICE_PRECISION for ${variantId}`);
    return;
  }
  if (netMinor > 0) {
    found.set(variantId, { catalogVariantId: variantId, netMinor, priceGroupId });
  }
};

/**
 * The customer's group price of each unit, by Catalog Variant id: only Prices Pricing found in the customer's own Price
 * Group. A unit priced from the no-group Price, a guest and a session the portal does not admit get none (the shared
 * price stays). `charged` (cart quote and order): a read that fails or that Pricing could not decide fails the call,
 * so a customer is never charged a guest price in place of their own; otherwise the shared price is shown.
 */
interface CustomerPrices {
  bps: number;
  groups: ReadonlyMap<string, CustomerGroupPriceClaim>;
}
const readGroupPrices = async (
  refs: readonly CatalogRefs[],
  scope: PriceScope,
  operation: Operation,
  charged: boolean,
  account: CustomerPriceAccountPort,
): Promise<CustomerPrices> => {
  const found = new Map<string, CustomerGroupPriceClaim>();
  let bps = 0;
  // The visitor's own request (its headers make the render dynamic: a personal price is never prerendered).
  const portal = await account.requestPortal();
  if (portalCookie(portal.cookie) === "") {
    return { bps, groups: found };
  }
  const fail = (reason: string) => {
    if (charged) {
      throw new Error(`Customer group prices unavailable: ${reason}`);
    }
    storefrontRuntime.runSync(
      Console.error(`[ontos] customer group prices: ${reason}; shown at the shared price`),
    );
  };
  try {
    const askPage = async (index: number): Promise<Response> =>
      await account.portalRequest(
        "prices",
        portal.origin,
        portal.cookie,
        {
          currencyCode: scope.currencyCode,
          marketId: scope.marketId,
          unit: { quantity: scope.unitQuantity, unitId: scope.unitId },
          variants: refs.slice(index, index + PAGE).map((ref) => ({
            productId: ref.catalogProductId,
            variantId: ref.catalogVariantId,
          })),
        },
        undefined,
        { operation },
      );
    /** One page of the answer; `false` once no later page may be read. */
    const collectPage = async (response: Response, first: boolean): Promise<boolean> => {
      if (!response.ok) {
        fail(
          `HTTP ${response.status} ${/"code":"(?<code>[\w.-]+)"/u.exec(await response.text())?.groups?.code ?? ""}`,
        );
        return false;
      }
      const answer = decodePriceAnswer(await response.json());
      if (Option.isNone(answer) || answer.value.outcome !== "PRICED") {
        fail(
          Option.match(answer, {
            onNone: () => "malformed page",
            onSome: ({ outcome }) => outcome,
          }),
        );
        return false;
      }
      const rate = answer.value.dealerDiscountBps ?? 0;
      if (!first && rate !== bps) {
        fail("Dealer discount changed between pages");
        bps = 0;
        found.clear();
        return false;
      }
      bps = rate;
      for (const price of answer.value.prices) {
        collectGroupPrice(price, scope.currencyCode, found, fail);
      }
      return true;
    };
    // Pages do not depend on each other, so a listing of many variants waits for one round, not for its reads in a row.
    const readRound = async (from: number): Promise<CustomerPrices> => {
      operation.check();
      const indexes = Array.from({ length: OWNER_WORK_LIMIT }, (_, page) => from + page * PAGE);
      const round = indexes.filter((index) => index < refs.length);
      const responses = await Promise.all(round.map(askPage));
      for (const [page, response] of responses.entries()) {
        // The portal no longer admits the session: the visitor is a guest. In page order, so it never hides the failed
        // read of an earlier page, which must refuse a charge.
        if (response.status === 401 || response.status === 403) {
          return { bps: 0, groups: new Map() };
        }
        // Do not request later pages after a malformed page or failed read.
        // oxlint-disable-next-line no-await-in-loop -- The bodies are buffered; pages are laid over in their order.
        if (!(await collectPage(response, from === 0 && page === 0))) {
          return { bps, groups: found };
        }
      }
      const next = from + OWNER_WORK_LIMIT * PAGE;
      return next < refs.length ? await readRound(next) : { bps, groups: found };
    };
    return await readRound(0);
  } catch (error) {
    operation.check();
    if (isOperationError(error) || charged) {
      throw error;
    }
    storefrontRuntime.runSync(
      Console.error(
        `[ontos] customer group prices failed (${String(error)}); shown at the shared price`,
      ),
    );
    return { bps: 0, groups: new Map() };
  }
};

/** Price list overrides public breaks. Otherwise keep each break, discounting its own net only once. */
const offerOf = (
  unit: CatalogProduct | CatalogProductVariant,
  tiers: CatalogProductVariant["priceTiers"],
  vatRate: number | undefined,
  prices: CustomerPrices,
):
  | {
      customerPrice: CatalogCustomerPrice;
      priceMinor: number;
      priceTiers: CatalogProductVariant["priceTiers"];
    }
  | undefined => {
  const { catalogVariantId, minimumQuantity, priceMinor } = unit;
  if (
    catalogVariantId === undefined ||
    vatRate === undefined ||
    (unit.priceUnavailableReason ?? "") !== "" ||
    priceMinor <= 0
  ) {
    return undefined;
  }
  const group = prices.groups.get(catalogVariantId);
  const bps = dealerDiscountAllowed(unit, getBrandId() === "akros") ? prices.bps : 0;
  if (group === undefined && bps === 0) {
    return undefined;
  }
  const baseNet = tiers.find((tier) => tier.priceMinor === priceMinor)?.priceExcludingVatMinor;
  const sourceNet = group?.netMinor ?? baseNet;
  if (sourceNet === undefined) {
    return undefined;
  }
  const netMinor = discountedNetMinor(sourceNet, bps);
  const customerPrice: CatalogCustomerPrice = {
    basePriceMinor: priceMinor,
    catalogVariantId,
    netMinor,
  };
  if (baseNet !== undefined) {
    customerPrice.basePriceExcludingVatMinor = baseNet;
  }
  if (bps > 0) {
    customerPrice.dealerDiscountBps = bps;
  }
  if (group !== undefined) {
    customerPrice.priceGroupId = group.priceGroupId;
    customerPrice.groupNetMinor = group.netMinor;
  }
  const gross = grossOf(netMinor, vatRate);
  const priceTiers =
    group === undefined
      ? tiers.map((tier) => {
          const net = discountedNetMinor(tier.priceExcludingVatMinor, bps);
          return {
            ...tier,
            beforeDiscountMinor: tier.priceExcludingVatMinor,
            priceExcludingVatMinor: net,
            priceMinor: grossOf(net, vatRate),
          };
        })
      : [
          {
            beforeDiscountMinor: group.netMinor,
            minimumQuantity,
            priceExcludingVatMinor: netMinor,
            priceMinor: gross,
          },
        ];
  return { customerPrice, priceMinor: gross, priceTiers };
};

const personalizedProduct = (product: CatalogProduct, prices: CustomerPrices): CatalogProduct => {
  const offer = offerOf(product, product.detail.priceTiers, product.vatRate, prices);
  if (offer === undefined) {
    return product;
  }
  const { priceTiers, ...amounts } = offer;
  return {
    ...Struct.omit(product, ["originalPriceMinor"]),
    ...amounts,
    detail: { ...product.detail, priceTiers },
  };
};

const cheapestVariant = (
  variants: readonly CatalogProductVariant[],
): CatalogProductVariant | undefined => {
  let cheapest: CatalogProductVariant | undefined;
  const stocked =
    getBrandId() === "akros" &&
    variants.some((variant) => variant.stockCount > 0 && variant.priceMinor > 0);
  for (const variant of variants) {
    if (
      (!stocked || variant.stockCount > 0) &&
      (variant.priceUnavailableReason ?? "") === "" &&
      variant.priceMinor > 0 &&
      (cheapest === undefined || variant.priceMinor < cheapest.priceMinor)
    ) {
      cheapest = variant;
    }
  }
  return cheapest;
};

const summaryAtPrice = (product: CatalogProduct, cheapest: CatalogProductVariant) => {
  const summary = {
    ...Struct.omit(product.variantSummary, ["minNetPriceMinor"]),
    minGrossPriceMinor: cheapest.priceMinor,
  };
  const net = cheapest.priceTiers.find(
    (tier) => tier.priceMinor === cheapest.priceMinor,
  )?.priceExcludingVatMinor;
  return net === undefined ? summary : { ...summary, minNetPriceMinor: net };
};

/** The product (or its variants) at the customer's group prices; units without one are returned as they are. */
const personalized = (product: CatalogProduct, prices: CustomerPrices): CatalogProduct => {
  if (product.catalogProductId === undefined) {
    return product;
  }
  if (product.variantSummary.count === 0 && product.detail.variants.length === 0) {
    return personalizedProduct(product, prices);
  }
  let changed = false;
  const variants = product.detail.variants.map((variant) => {
    const offer = offerOf(variant, variant.priceTiers, variant.vatRate ?? product.vatRate, prices);
    if (offer === undefined) {
      return variant;
    }
    changed = true;
    return { ...Struct.omit(variant, ["originalPriceMinor"]), ...offer };
  });
  if (!changed) {
    return product;
  }
  // The group's own price, its card and the variant its search hit stands for are the customer's prices too: the
  // cheapest priced variant after repricing, and the matched offer repriced by its exact variant.
  const cheapest = cheapestVariant(variants);
  const repriced = (offer: CatalogSearchVariantOffer): CatalogSearchVariantOffer => {
    const variant = variants.find((entry) => entry.id === offer.id);
    if (variant?.customerPrice === undefined) {
      return offer;
    }
    const rest = Struct.omit(offer, ["originalPriceMinor"]);
    return {
      ...rest,
      priceExcludingVatMinor: variant.customerPrice.netMinor,
      priceMinor: variant.priceMinor,
    };
  };
  const match = product.searchMatch;
  let searchMatch = match;
  if (match?.kind === "single") {
    searchMatch = { ...match, variant: repriced(match.variant) };
  } else if (match?.kind !== "multiple" && match?.onlyVariant !== undefined) {
    searchMatch = { ...match, onlyVariant: repriced(match.onlyVariant) };
  }
  // „Vaše cena“ of a card is the price of the one variant it stands for; a group card shows the price per variant.
  let shown: CatalogProductVariant | undefined;
  if (match?.kind === "single") {
    shown = variants.find((variant) => variant.id === match.variant.id);
  } else if (variants.length === 1) {
    [shown] = variants;
  }
  const rest = Struct.omit(product, ["customerPrice", "originalPriceMinor", "searchMatch"]);
  const priced: CatalogProduct = {
    ...rest,
    detail: {
      ...product.detail,
      priceTiers: cheapest?.priceTiers ?? product.detail.priceTiers,
      variants,
    },
  };
  if (cheapest !== undefined) {
    priced.priceMinor = cheapest.priceMinor;
    priced.variantSummary = summaryAtPrice(product, cheapest);
  }
  if (shown?.customerPrice !== undefined) {
    priced.customerPrice = shown.customerPrice;
  }
  if (searchMatch !== undefined) {
    priced.searchMatch = searchMatch;
  }
  return priced;
};

type LoadCatalog = () => Promise<{ readonly readProducts: typeof catalogRead }>;

/**
 * Listing cards carry no variant records, so a Symmy-linked group's variants (and their Catalog variants) are read
 * in full for a signed-in visitor before Pricing is asked: the shared answer (`shared`: no customer prices, never
 * personalised itself). A guest reads nothing more; a failed read leaves the cards at the shared price.
 */
const withVariantRecords = async (
  catalog: LoadCatalog,
  products: readonly CatalogProduct[],
  operation: Operation,
  account: CustomerPriceAccountPort,
): Promise<readonly CatalogProduct[]> => {
  const groups = products.filter(
    (product) =>
      product.catalogProductId !== undefined &&
      product.variantSummary.count > 0 &&
      product.detail.variants.length === 0,
  );
  if (groups.length === 0) {
    return products;
  }
  const portal = await account.requestPortal();
  if (portalCookie(portal.cookie) === "") {
    return products;
  }
  const details = new Map<string, CatalogProduct["detail"]>();
  try {
    // catalog-server lays these prices over its reads: imported here, when a page needs it.
    const { readProducts } = await catalog();
    const productIds = groups.map((product) => product.id);
    // The variant budget can end a full read after just one group. Only accept advancing
    // product offsets within this selection, so at most one read per group is possible.
    const readPart = async (offset: number): Promise<void> => {
      operation.check();
      const full = await readProducts(
        { offset, pageSize: groups.length, productIds },
        "full",
        false,
        { operation, shared: true },
      );
      for (const product of full.products) {
        details.set(product.id, product.detail);
      }
      const next = full.nextOffset;
      if (next !== undefined && Number.isInteger(next) && next > offset && next < groups.length) {
        await readPart(next);
      }
    };
    await readPart(0);
  } catch (error) {
    operation.check();
    if (isOperationError(error)) {
      throw error;
    }
    storefrontRuntime.runSync(
      Console.error(
        `[ontos] customer group prices: variants unread (${String(error)}); unread groups shown at the shared price`,
      ),
    );
  }
  if (details.size === 0) {
    return products;
  }
  const grouped = new Set(groups);
  return products.map((product) => {
    const detail = grouped.has(product) ? details.get(product.id) : undefined;
    return detail === undefined
      ? product
      : {
          ...product,
          detail: { ...product.detail, priceTiers: detail.priceTiers, variants: detail.variants },
        };
  });
};

/**
 * The page with the signed-in customer's own group prices on its Symmy-linked units (a new page; the shared answer is
 * never changed). Only a page in the currency of the company's ERP prices is repriced.
 */
export const createCustomerPriceReader =
  (account: CustomerPriceAccountPort, catalog: LoadCatalog) =>
  async (page: ProductPage, operation: Operation, charged = false): Promise<ProductPage> => {
    if (!page.products.some((product) => product.catalogProductId !== undefined)) {
      return page;
    }
    const channel = await requestChannel();
    const scope = priceScope(
      channel === "B2B" ? "AKROS_B2B_ERP_OFFERS" : "ONTOS_STOREFRONT_ERP_OFFERS",
    );
    if (
      scope === undefined ||
      scope.channelId !== channel ||
      currencyOf(page.market) !== scope.currencyCode
    ) {
      return page;
    }
    const products = await withVariantRecords(catalog, page.products, operation, account);
    const refs = refsOf(products);
    if (refs.length === 0) {
      return page;
    }
    const prices = await readGroupPrices(refs, scope, operation, charged, account);
    if (prices.groups.size === 0 && prices.bps === 0) {
      return page;
    }
    // A card without a price of its own stays the shared card, without the variants read for it.
    return {
      ...page,
      products: products.map((product, index) => {
        const priced = personalized(product, prices);
        return priced === product ? (page.products[index] ?? product) : priced;
      }),
    };
  };

export const withCustomerPrices = createCustomerPriceReader(
  { portalRequest, requestPortal },
  async () => await import("./catalog-server"),
);

/** The group price claim of one cart line, from a page read with `withCustomerPrices` (charged). */
const customerPriceOf = (
  page: ProductPage,
  line: { productId: string; variantId?: string },
): CatalogCustomerPrice | undefined => {
  const product = page.products.find((candidate) => candidate.id === line.productId);
  const unit =
    (line.variantId ?? "") === ""
      ? product
      : product?.detail.variants.find((variant) => variant.id === line.variantId);
  return unit?.customerPrice;
};

export const dealerDiscountOf = (
  page: ProductPage,
  line: { productId: string; variantId?: string },
) => customerPriceOf(page, line)?.dealerDiscountBps;

export const groupPriceClaimOf = (
  page: ProductPage,
  line: { productId: string; variantId?: string },
): CustomerGroupPriceClaim | undefined => {
  const price = customerPriceOf(page, line);
  return price?.priceGroupId === undefined
    ? undefined
    : {
        catalogVariantId: price.catalogVariantId,
        netMinor: price.groupNetMinor ?? price.netMinor,
        priceGroupId: price.priceGroupId,
      };
};
