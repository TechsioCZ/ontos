import { getBrandId } from "@/brand/market-policy";
import type { readProducts as catalogRead } from "./catalog-server";
import "server-only";
import { inDetached } from "./detached";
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
// this storefront's company); a company without an entry has no group prices. A company's buyer is priced in the same
// scope: Commerce prices the session's own company or, without one, the retail profile.
import { createOperation, isOperationError, OWNER_WORK_LIMIT } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Console, Option, Result, Schema, Struct } from "effect";
import { headers } from "next/headers";
import { portalCookie, portalRequest, requestPortal } from "./account";
import type { ProductPage } from "./catalog-projection";
import type {
  CatalogCustomerPrice,
  CatalogProduct,
  CatalogProductVariant,
  CatalogSearchVariantOffer,
} from "./catalog-types";
import { getConfig } from "./config";
import { readyForShoppers } from "./readiness";
import { OntosError } from "./gateway";
import { storefrontRuntime } from "./runtime";
import { followed } from "./shared-read";
import { isWarmUpVisit } from "./shopper-requests";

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
  channelId: Schema.Literal("B2C"),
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

const VARIABLE = "ONTOS_STOREFRONT_ERP_OFFERS";
const scopes = new Map<string, PriceScope | undefined>();
/** This company's entry of the JSON object keyed by Legal Entity id; a malformed entry fails loudly. */
const priceScope = (): PriceScope | undefined => {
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

/** One line of a cart: the unit whose price is charged. */
interface PricedUnit {
  readonly productId: string;
  readonly variantId?: string;
}
const unitKey = ({ productId, variantId = "" }: PricedUnit) => `${productId}|${variantId}`;

// Which Catalog ids stand behind a unit, or null for a unit without an ERP link: a public fact this process has already
// read. It only lets a charge ask for its prices while its products are read again; it never answers for either of them.
// Pages and route handlers are separate bundles, so they keep it together.
const LINKS = Symbol.for("ontos.akros-storefront.price-links");
const MAX_LINKS = 10_000;
// SAFETY: this module alone initializes the process-wide LINKS symbol with the declared type.
const linkStore = globalThis as typeof globalThis & { [LINKS]?: Map<string, CatalogRefs | null> };
linkStore[LINKS] ??= new Map<string, CatalogRefs | null>();
const links = linkStore[LINKS];

const keepLink = (unit: PricedUnit, catalogProductId?: string, catalogVariantId?: string) => {
  const key = unitKey(unit);
  links.delete(key);
  links.set(
    key,
    catalogProductId === undefined || catalogVariantId === undefined
      ? null
      : { catalogProductId, catalogVariantId },
  );
};

/** Keeps the Catalog ids of the units a full product read named; the oldest ones make room. */
export const rememberPriceLinks = (products: readonly CatalogProduct[]) => {
  for (const { catalogProductId, catalogVariantId, detail, id, variantSummary } of products) {
    if (variantSummary.count === 0 && detail.variants.length === 0) {
      keepLink({ productId: id }, catalogProductId, catalogVariantId);
    }
    for (const variant of detail.variants) {
      keepLink(
        { productId: id, variantId: variant.id },
        catalogProductId,
        variant.catalogVariantId,
      );
    }
  }
  for (const key of links.keys()) {
    if (links.size <= MAX_LINKS) {
      break;
    }
    links.delete(key);
  }
};

/** Prices asked for before the products they belong to were read again. */
export interface EarlyPrices {
  readonly prices: Promise<CustomerPrices>;
  readonly refs: readonly CatalogRefs[];
}
/** The products now name exactly the Catalog units the prices were asked for. */
const askedFor = (early: EarlyPrices, refs: readonly CatalogRefs[]) => {
  const asked = new Map(early.refs.map((ref) => [ref.catalogVariantId, ref.catalogProductId]));
  return (
    asked.size === refs.length &&
    refs.every((ref) => asked.get(ref.catalogVariantId) === ref.catalogProductId)
  );
};

/** Each variant on its own: an unknown or refused one never masks a sibling price. False when it is undecided. */
const collectGroupPrice = (
  price: PricedVariant,
  expectedCurrency: string,
  found: Map<string, CustomerGroupPriceClaim>,
  fail: (reason: string) => void,
): boolean => {
  if (price.outcome !== "PRICE_FOUND") {
    // Business absence is not a broken assignment or conflicting owner state.
    if (price.outcome !== "NO_APPLICABLE_PRICE") {
      fail(`${price.outcome} for ${price.variantId}`);
      return false;
    }
    return true;
  }
  const { currencyCode, netAmount, priceGroupId, variantId } = price;
  // Only the customer's own Price Group is a personal price; the no-group Price is the shared one.
  if (priceGroupId === undefined || currencyCode !== expectedCurrency) {
    return true;
  }
  const netMinor = exactHundredthsOf(netAmount);
  if (netMinor === undefined) {
    // The shop sells in whole haléře: a group price with more decimals is never rounded, nor replaced by the shared one.
    fail(`PRICE_PRECISION for ${variantId}`);
    return false;
  }
  if (netMinor > 0) {
    found.set(variantId, { catalogVariantId: variantId, netMinor, priceGroupId });
  }
  return true;
};

/**
 * The customer's group price of each unit, by Catalog Variant id: only Prices Pricing found in the customer's own Price
 * Group. A guest and a session the portal does not admit get none and see the shared prices. When a read fails or
 * Pricing cannot decide, a charge (cart quote and order) fails as a whole; a page shows that unit without an amount.
 * A signed-in customer is never shown or charged the shared price in place of their own.
 */
interface CustomerPrices {
  bps: number;
  /** The variants Pricing decided (a price or none applicable); absent for a guest, whose price is the shared one. */
  decided?: ReadonlySet<string>;
  groups: ReadonlyMap<string, CustomerGroupPriceClaim>;
  /** The portal no longer admits the session this request carries. */
  sessionRefused?: true;
}
/** The refusals the edge declares repeatable (`RETRY_READ`), but no timeout: that one has spent the page's time already. */
const passingCode = Schema.Literals(["CUSTOMER_DATA_UNAVAILABLE", "AUTHORIZATION_UNAVAILABLE"]);
const isPassingCode = Schema.is(passingCode);
const decodePassing = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: passingCode })),
);
const passesSoon = async (answer: PromiseSettledResult<Response>): Promise<boolean> => {
  if (answer.status === "rejected") {
    return OntosError.is(answer.reason) && isPassingCode(answer.reason.code);
  }
  return (
    answer.value.status === 503 && Option.isSome(decodePassing(await answer.value.clone().text()))
  );
};
/** Only a refusal this quick leaves a page the time to ask again. */
const REPEAT_WITHIN_MS = 1000;
const REPEAT_PAUSE_MS = 200;
/** One passing refusal would leave a whole page without a price: the question is asked once more. */
const askedTwice = async (ask: () => Promise<Response>, lifetime: Operation): Promise<Response> => {
  const askedAt = performance.now();
  const first = ask();
  const [answer] = await Promise.allSettled([first]);
  if (performance.now() - askedAt >= REPEAT_WITHIN_MS || !(await passesSoon(answer))) {
    return await first;
  }
  await storefrontRuntime.runPromise(lifetime.wait(REPEAT_PAUSE_MS));
  return await ask();
};

const readGroupPrices = async (
  refs: readonly CatalogRefs[],
  scope: PriceScope,
  operation: Operation,
  charged: boolean,
  account: CustomerPriceAccountPort,
): Promise<CustomerPrices> => {
  const found = new Map<string, CustomerGroupPriceClaim>();
  const decided = new Set<string>();
  let bps = 0;
  // The visitor's own request (its headers make the render dynamic: a personal price is never prerendered).
  const portal = await account.requestPortal();
  if (portalCookie(portal.cookie) === "") {
    return { bps, groups: found };
  }
  if (refs.length === 0) {
    return { bps, decided, groups: found };
  }
  const fail = (reason: string) => {
    if (charged) {
      throw new Error(`Customer group prices unavailable: ${reason}`);
    }
    storefrontRuntime.runSync(
      Console.error(`[ontos] customer group prices: ${reason}; shown without an amount`),
    );
  };
  try {
    const askPage = async (index: number, lifetime: Operation): Promise<Response> =>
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
        { operation: lifetime },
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
        decided.clear();
        return false;
      }
      bps = rate;
      for (const price of answer.value.prices) {
        if (collectGroupPrice(price, scope.currencyCode, found, fail)) {
          decided.add(price.variantId);
        }
      }
      return true;
    };
    // Pages do not depend on each other, so a listing of many variants waits for one round, not for its reads in a row.
    const readRound = async (from: number): Promise<CustomerPrices> => {
      operation.check();
      const indexes = Array.from({ length: OWNER_WORK_LIMIT }, (_, page) => from + page * PAGE);
      const round = indexes.filter((index) => index < refs.length);
      // The round's own lifetime within the request's: ending it stops the pages nobody will read.
      const lifetime = storefrontRuntime.runSync(
        createOperation({ parent: operation, signal: operation.signal }),
      );
      const asked = round.map(async (index) => {
        const ask = async () => await askPage(index, lifetime);
        // A charge asks once and fails as a whole.
        return await (charged ? ask() : askedTwice(ask, lifetime));
      });
      const settled = Promise.allSettled(asked);
      try {
        // Taken in page order, so a read that fails outright leaves the pages before it standing too.
        for (const [page, answer] of asked.entries()) {
          // oxlint-disable-next-line no-await-in-loop -- Every page of the round is already asked.
          const response = await answer;
          // The portal no longer admits the session: the visitor is a guest. In page order, so it never hides the failed
          // read of an earlier page, which must refuse a charge.
          if (response.status === 401 || response.status === 403) {
            return { bps: 0, groups: new Map(), sessionRefused: true };
          }
          // Do not request later pages after a malformed page or failed read.
          // oxlint-disable-next-line no-await-in-loop -- The bodies are buffered; pages are laid over in their order.
          if (!(await collectPage(response, from === 0 && page === 0))) {
            return { bps, decided, groups: found };
          }
        }
      } finally {
        // A failed page decides the answer: the pages after it are stopped, and have given their places back.
        lifetime.dispose();
        await settled;
      }
      const next = from + OWNER_WORK_LIMIT * PAGE;
      return next < refs.length ? await readRound(next) : { bps, decided, groups: found };
    };
    return await readRound(0);
  } catch (error) {
    operation.check();
    if (charged) {
      throw error;
    }
    storefrontRuntime.runSync(
      Console.error(
        `[ontos] customer group prices failed (${String(error)}); shown without an amount`,
      ),
    );
    return { bps, decided, groups: found };
  }
};

/** Price list overrides public breaks. Otherwise keep each break, discounting its own net only once. */
const offerOf = (
  unit: CatalogProduct | CatalogProductVariant,
  tiers: CatalogProductVariant["priceTiers"],
  vatRate: number | undefined,
  prices: CustomerPrices,
  akros: boolean,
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
  const bps = dealerDiscountAllowed(unit, akros) ? prices.bps : 0;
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
  const offer = offerOf(
    product,
    product.detail.priceTiers,
    product.vatRate,
    prices,
    getBrandId() === "akros",
  );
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

/**
 * „Vaše cena“ of a card is the price of the one variant it stands for; a group card shows the price per variant, also
 * where a category's word names one variant of it (`matchedOnly`).
 */
const shownVariant = (
  { searchMatch }: CatalogProduct,
  variants: readonly CatalogProductVariant[],
  matchedOnly: boolean,
): CatalogProductVariant | undefined => {
  if (matchedOnly && searchMatch?.kind === "single") {
    return variants.find(({ id }) => id === searchMatch.variant.id);
  }
  return variants.length === 1 ? variants[0] : undefined;
};

/** The product (or its variants) at the customer's group prices; units without one are returned as they are. */
const personalized = (
  product: CatalogProduct,
  prices: CustomerPrices,
  matchedOnly: boolean,
): CatalogProduct => {
  if (product.catalogProductId === undefined) {
    return product;
  }
  if (product.variantSummary.count === 0 && product.detail.variants.length === 0) {
    return personalizedProduct(product, prices);
  }
  let changed = false;
  // Read once: a group can have hundreds of variants.
  const akros = getBrandId() === "akros";
  const variants = product.detail.variants.map((variant) => {
    const vatRate = variant.vatRate ?? product.vatRate;
    const offer = offerOf(variant, variant.priceTiers, vatRate, prices, akros);
    if (offer === undefined) {
      return variant;
    }
    changed = true;
    const { originalPriceMinor: _originalPriceMinor, ...rest } = variant;
    return { ...rest, ...offer };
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
  const shown = shownVariant(product, variants, matchedOnly);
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

/** A Symmy-linked group without its variant records: nobody could ask for its prices yet. */
const lacksVariants = (product: CatalogProduct) =>
  product.catalogProductId !== undefined &&
  product.variantSummary.count > 0 &&
  product.detail.variants.length === 0;

type LoadCatalog = () => Promise<{ readonly readProducts: typeof catalogRead }>;

interface RecordLimits {
  /** At most this many owner reads; the groups after them are left to the price read. */
  readonly reads?: number;
  /** False: these records take no place in the background renewal of visited answers (shared-read.ts). */
  readonly renewable?: boolean;
}

/**
 * The public variant records of these groups, in full, into `details`. The early read and the price read both ask through
 * here: equal groups are equal shared reads, so the later one joins the earlier.
 */
const readVariantRecords = async (
  catalog: LoadCatalog,
  groups: readonly CatalogProduct[],
  operation: Operation,
  details: Map<string, CatalogProduct["detail"]>,
  { reads = groups.length, renewable = true }: RecordLimits = {},
): Promise<void> => {
  // catalog-server lays these prices over its reads: imported here, when a page needs it.
  const { readProducts } = await catalog();
  const productIds = groups.map((product) => product.id);
  // The variant budget can end a full read after just one group. Only accept advancing
  // product offsets within this selection, so at most one read per group is possible.
  const readPart = async (offset: number, left: number): Promise<void> => {
    operation.check();
    const full = await readProducts(
      { offset, pageSize: groups.length, productIds },
      "full",
      false,
      {
        operation,
        renewable,
        shared: true,
      },
    );
    for (const product of full.products) {
      details.set(product.id, product.detail);
    }
    const next = full.nextOffset;
    if (
      left > 1 &&
      next !== undefined &&
      Number.isInteger(next) &&
      next > offset &&
      next < groups.length
    ) {
      await readPart(next, left - 1);
    }
  };
  await readPart(0, reads);
};

/**
 * Reads the variant records the prices of these cards will need before any customer asks for them: the slowest public part
 * of a signed-in page, and otherwise always paid by its first customer. Nothing waits for it, it carries no session and
 * no price, and a failed read is left to the price read, which asks again.
 */
const startGroups = async (
  catalog: LoadCatalog,
  groups: readonly CatalogProduct[],
  limits?: RecordLimits,
) => {
  // Its own lifetime: the page that starts it may be answered long before the owner, and a customer's page spends its one
  // deadline on the cards, these records and the prices together.
  const operation = storefrontRuntime.runSync(createOperation());
  try {
    await inDetached(
      async () => await readVariantRecords(catalog, groups, operation, new Map(), limits),
    );
  } catch {
    // The price read asks again and reports its own failure.
  } finally {
    operation.dispose();
  }
};

/** The one variant a search hit stands for: its card shows that variant's price and no other of the group. */
const matchedVariantId = ({ searchMatch }: CatalogProduct): string | undefined =>
  searchMatch?.kind === "single" ? searchMatch.variant.id : undefined;

/** The public record of exactly the variant each of these hits stands for, in one read, into `details`. */
const readMatchedRecords = async (
  catalog: LoadCatalog,
  hits: readonly CatalogProduct[],
  operation: Operation,
  details: Map<string, CatalogProduct["detail"]>,
): Promise<void> => {
  const { readProducts } = await catalog();
  const { products } = await readProducts(
    {
      pageSize: hits.length,
      productIds: hits.map(({ id }) => id),
      variantIds: hits.flatMap((hit) => matchedVariantId(hit) ?? []),
    },
    "full",
    false,
    // A search term's own selection: nobody is served by reading it again at every catalogue change.
    { operation, renewable: false, shared: true },
  );
  for (const { detail, id } of products) {
    details.set(id, detail);
  }
};

/**
 * Listing cards carry no variant records, so a Symmy-linked group's variants (and their Catalog variants) are read
 * in full for a signed-in visitor before Pricing is asked: the shared answer (`shared`: no customer prices, never
 * personalised itself). With `matchedOnly`, of a hit that stands for one variant only that one is read, and so priced. A
 * guest reads nothing more; a failed read leaves the cards without an amount.
 */
const withVariantRecords = async (
  catalog: LoadCatalog,
  products: readonly CatalogProduct[],
  operation: Operation,
  charged: boolean,
  account: CustomerPriceAccountPort,
  matchedOnly: boolean,
): Promise<readonly CatalogProduct[]> => {
  const groups = products.filter(lacksVariants);
  if (groups.length === 0) {
    return products;
  }
  const portal = await account.requestPortal();
  if (portalCookie(portal.cookie) === "") {
    return products;
  }
  const details = new Map<string, CatalogProduct["detail"]>();
  const narrowed = (group: CatalogProduct) => matchedOnly && matchedVariantId(group) !== undefined;
  const matched = groups.filter(narrowed);
  const whole = groups.filter((group) => !narrowed(group));
  try {
    // Both settle, so a read that fails leaves the other one's cards their prices.
    const reads = await Promise.allSettled([
      whole.length > 0 && readVariantRecords(catalog, whole, operation, details),
      matched.length > 0 && readMatchedRecords(catalog, matched, operation, details),
    ]);
    for (const read of reads) {
      if (read.status === "rejected") {
        throw read.reason;
      }
    }
  } catch (error) {
    operation.check();
    if (charged && isOperationError(error)) {
      throw error;
    }
    storefrontRuntime.runSync(
      Console.error(
        `[ontos] customer group prices: variants unread (${String(error)}); unread groups shown without an amount`,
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

/** No amount: the shared one is not the customer's, and theirs is not known. */
const NO_PRICE = { priceMinor: 0, priceUnavailableReason: "missing-price" } as const;

/** A unit without a price for any reason of its own keeps that reason. */
const withoutAmount = (variant: CatalogProductVariant): CatalogProductVariant => {
  if ((variant.priceUnavailableReason ?? "") !== "") {
    return variant;
  }
  const {
    customerPrice: _customerPrice,
    originalPriceMinor: _originalPriceMinor,
    ...rest
  } = variant;
  return { ...rest, ...NO_PRICE, priceTiers: [] };
};

/**
 * The product with no amount on the units whose own price is undecided. A group with one such variant has no known
 * lowest price either; its other variants keep theirs.
 */
const withheld = (product: CatalogProduct, decided: ReadonlySet<string>): CatalogProduct => {
  const isUndecided = ({ catalogVariantId }: CatalogProduct | CatalogProductVariant) =>
    catalogVariantId !== undefined && !decided.has(catalogVariantId);
  const units =
    product.variantSummary.count === 0 && product.detail.variants.length === 0
      ? [product]
      : product.detail.variants;
  const undecided = product.catalogProductId !== undefined && units.some(isUndecided);
  if (!undecided && !lacksVariants(product)) {
    return product;
  }
  const variants = product.detail.variants.map((variant) =>
    isUndecided(variant) ? withoutAmount(variant) : variant,
  );
  const offerWithheld = (offer: CatalogSearchVariantOffer): CatalogSearchVariantOffer => {
    const variant = variants.find(({ id }) => id === offer.id);
    return variant !== undefined && (variant.priceUnavailableReason ?? "") === ""
      ? offer
      : { ...Struct.omit(offer, ["originalPriceMinor", "priceExcludingVatMinor"]), ...NO_PRICE };
  };
  const { searchMatch: match, ...rest } = Struct.omit(product, [
    "customerPrice",
    "originalPriceMinor",
  ]);
  const card: CatalogProduct = {
    ...rest,
    ...NO_PRICE,
    detail: { ...product.detail, priceTiers: [], variants },
    variantSummary: {
      ...Struct.omit(product.variantSummary, ["minNetPriceMinor"]),
      minGrossPriceMinor: null,
    },
  };
  if (match?.kind === "single") {
    card.searchMatch = { ...match, variant: offerWithheld(match.variant) };
  } else if (match !== undefined) {
    card.searchMatch =
      match.kind !== "multiple" && match.onlyVariant !== undefined
        ? { ...match, onlyVariant: offerWithheld(match.onlyVariant) }
        : match;
  }
  return card;
};

/** The scope the units of this page are priced in, or undefined when none of them can have a customer price. */
const pageScope = (page: ProductPage): PriceScope | undefined => {
  if (!page.products.some((product) => product.catalogProductId !== undefined)) {
    return undefined;
  }
  const scope = priceScope();
  return scope !== undefined && currencyOf(page.market) === scope.currencyCode ? scope : undefined;
};

/** Starts the public reads the customer prices of these cards will wait for (see `startGroups`). */
export const createVariantRecordStarter =
  (catalog: LoadCatalog) =>
  async (page: ProductPage): Promise<void> => {
    const groups = page.products.filter(lacksVariants);
    if (groups.length > 0 && pageScope(page) !== undefined) {
      await followed(startGroups(catalog, groups));
    }
  };

/** A large group fills an owner read alone: the landing's cards could otherwise take one read each in every round. */
const WARM_UP_READS = 4;
/**
 * The same reads for the landing's cards, when the shop's own warm-up visits it. Only there: the lists of a whole round
 * would push each other, and the landing, out of the shared answers. Only once the shop takes traffic, so they never
 * hold a deploy; and never renewed behind a catalogue change, where the pages' own cards come first. The page does not
 * wait for them, the warm-up's next step does.
 */
export const createVariantRecordWarmUp =
  (catalog: LoadCatalog, isDue: () => Promise<boolean>) =>
  async (page: ProductPage): Promise<void> => {
    const groups = page.products.filter(lacksVariants);
    if (groups.length > 0 && (await isDue()) && pageScope(page) !== undefined) {
      void followed(startGroups(catalog, groups, { reads: WARM_UP_READS, renewable: false }));
    }
  };

/**
 * Asks for the charged prices of a cart whose Catalog ids are all known, beside the fresh read of its products. The
 * reader below takes the answer only when that read names the same ids; otherwise it asks again.
 */
export const createEarlyPrices =
  (account: CustomerPriceAccountPort) =>
  async (units: readonly PricedUnit[], operation: Operation): Promise<EarlyPrices | undefined> => {
    const refs = new Map<string, CatalogRefs>();
    for (const unit of units) {
      const link = links.get(unitKey(unit));
      if (link === undefined) {
        return undefined;
      }
      if (link !== null) {
        refs.set(link.catalogVariantId, link);
      }
    }
    const scope = priceScope();
    if (scope === undefined || refs.size === 0) {
      return undefined;
    }
    const asked = [...refs.values()];
    const prices = readGroupPrices(asked, scope, operation, true, account);
    // A failure counts only where the answer is used: the products may name other ids by now.
    void Promise.allSettled([prices]);
    return { prices, refs: asked };
  };

/**
 * The page with the signed-in customer's own group prices on its Symmy-linked units (a new page; the shared answer is
 * never changed). Only a page in the currency of the company's ERP prices is repriced. `charged`: a price that stays
 * undecided fails the call; otherwise its unit is shown without an amount. `early`: prices a charge asked for meanwhile.
 * `matchedOnly`: the reader's pages show a hit of one variant as that variant, never as its group. A category filtered by
 * a word gets the same hits and shows the group's lowest price, which only all its variants can tell.
 */
export const createCustomerPriceReader =
  (account: CustomerPriceAccountPort, catalog: LoadCatalog, matchedOnly = false) =>
  async (
    page: ProductPage,
    operation: Operation,
    charged = false,
    early?: EarlyPrices,
  ): Promise<ProductPage> => {
    const scope = pageScope(page);
    if (scope === undefined) {
      return page;
    }
    const products = await withVariantRecords(
      catalog,
      page.products,
      operation,
      charged,
      account,
      matchedOnly,
    );
    const refs = refsOf(products);
    if (refs.length === 0 && (charged || !products.some(lacksVariants))) {
      return page;
    }
    const prices =
      charged && early !== undefined && askedFor(early, refs)
        ? await early.prices
        : await readGroupPrices(refs, scope, operation, charged, account);
    const { decided } = prices;
    if (prices.sessionRefused === true) {
      return { ...page, sessionRefused: true };
    }
    if (decided === undefined) {
      return page;
    }
    if (charged && refs.some(({ catalogVariantId }) => !decided.has(catalogVariantId))) {
      throw new Error("Customer group prices unavailable: a price was not answered");
    }
    // A card without a price of its own stays the shared card, without the variants read for it.
    let changed = false;
    const shown = products.map((product, index) => {
      const own = personalized(product, prices, matchedOnly);
      const priced = charged ? own : withheld(own, decided);
      if (priced === product) {
        return page.products[index] ?? product;
      }
      changed = true;
      return priced;
    });
    return changed ? { ...page, products: shown } : page;
  };

const account = { portalRequest, requestPortal };
const loadCatalog = async () => await import("./catalog-server");
export const startVariantRecords = createVariantRecordStarter(loadCatalog);
export const isWarmUpDue = async () =>
  readyForShoppers(process.uptime()) && isWarmUpVisit(await headers());
export const warmVariantRecords = createVariantRecordWarmUp(loadCatalog, isWarmUpDue);
export const withCustomerPrices = createCustomerPriceReader(account, loadCatalog);
/** For the header's search and the results page alone: see `matchedOnly`. */
export const withSearchHitPrices = createCustomerPriceReader(account, loadCatalog, true);
export const askEarlyPrices = createEarlyPrices(account);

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
