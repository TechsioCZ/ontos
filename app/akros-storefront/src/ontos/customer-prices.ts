import "server-only";
// The signed-in customer's own Price Group prices of the products imported or linked through the ERP connector Symmy
// (a product or variant carrying `catalogVariantId`). Merchandise holds only the no-group price every shopper sees;
// the customer's group price is in Pricing, which names a customer only for Commerce's portal. So the price is read
// per request through the portal route `/catalog-page-prices` with the visitor's own portal session (the same governed
// read the ERP section used), and laid over a copy of the shared catalogue answer, never into it. A guest (no portal
// session) makes no call. The prices are those of the Price key Symmy imports under (`ONTOS_STOREFRONT_ERP_OFFERS` of
// this storefront's company); a company without an entry has no group prices.
import {
  CatalogPagePriceFoundSchema,
  CatalogPagePriceSchema,
  CatalogPagePricedResponseSchema,
} from "@app/pricing-contracts/catalog-page-prices";
import { isOperationError } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Console, Match, Predicate, Result, Schema } from "effect";
import { portalCookie, portalRequest, readAccount, requestPortal } from "./account";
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
  readonly readAccount: typeof readAccount;
  readonly requestPortal: typeof requestPortal;
}

/** What a storefront order line sends merchandise for a unit priced at the customer's group price. */
export interface CustomerGroupPriceClaim {
  readonly catalogVariantId: string;
  readonly netMinor: number;
  readonly priceGroupId: string;
}

const VARIABLE = "ONTOS_STOREFRONT_ERP_OFFERS";
const CATALOG_MODULE = "commerce.catalog";
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;
/** Pricing answers at most 100 variants per page. */
const PAGE = 100;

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

/** Decimal text of a PRE_TAX amount in the currency's major unit (`4.69`) to minor units (469), as the Symmy copy reads it. */
const minorOf = (amount: string): number | undefined => {
  const match = /^(?<whole>\d+)(?:\.(?<fraction>\d+))?$/u.exec(amount.trim());
  if (match === null) {
    return undefined;
  }
  const minor = Math.round(
    Number(`${match.groups?.whole ?? "0"}.${match.groups?.fraction ?? "0"}`) * 100,
  );
  return Number.isSafeInteger(minor) && minor > 0 ? minor : undefined;
};

/** Gross per unit, rounded half-up per unit: merchandise's `grossUnitPriceMinor`, the price its checkout charges. */
const grossOf = (netMinor: number, vatRate: number) =>
  netMinor + Math.floor((netMinor * vatRate + 50) / 100);

// Every customer of this storefront belongs to its one Tenant: learned from the first admitted account.
let storefrontTenant: string | undefined;

// Use Pricing's tags, but read only the fields this storefront needs. An unrecognized item must
// not invalidate the other prices on the page, and an owner's terminal refusal must still fail a charge.
const isPricedPage = Schema.is(
  Schema.Struct({
    _tag: CatalogPagePricedResponseSchema.fields._tag,
    prices: Schema.Array(Schema.Unknown),
  }),
);
const priceOutcomeSchema = Schema.Struct({
  _tag: Schema.Union(CatalogPagePriceSchema.members.map((member) => member.fields._tag)),
  catalogSelection: Schema.optionalKey(Schema.Unknown),
  reason: Schema.optionalKey(Schema.Unknown),
});
const isPriceOutcome = Schema.is(priceOutcomeSchema);
const isVariantSelection = Schema.is(
  Schema.Struct({ variantRef: Schema.Struct({ resourceId: Schema.Unknown }) }),
);
const isFoundGroupPrice = Schema.is(
  Schema.Struct({
    _tag: CatalogPagePriceFoundSchema.fields._tag,
    catalogSelection: Schema.Struct({
      variantRef: Schema.Struct({ resourceId: Schema.String }),
    }),
    priceGroupSelector: Schema.Struct({
      kind: Schema.Literal("PRICE_GROUP"),
      priceGroupRef: Schema.Struct({ resourceId: Schema.String }),
    }),
    priceRevision: Schema.Struct({
      monetaryAmount: Schema.Struct({ amount: Schema.String, currencyCode: Schema.String }),
    }),
  }),
);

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

/** Parse each item independently: an unknown item never masks a sibling price or refusal. */
const collectGroupPrice = (
  price: typeof priceOutcomeSchema.Type,
  expectedCurrency: string,
  found: Map<string, CustomerGroupPriceClaim>,
  fail: (reason: string) => void,
): void => {
  const refused = Match.value(price._tag).pipe(
    Match.when("PRICE_FOUND", () => false),
    // Business absence is not a broken assignment or conflicting owner state.
    Match.when("NO_APPLICABLE_PRICE", () => false),
    Match.when("PRICING_CONFLICT", () => true),
    Match.when("PRICING_CONFIGURATION_ERROR", () => true),
    Match.when("PRICING_INDETERMINATE", () => true),
    Match.exhaustive,
  );
  if (refused) {
    const selection = price.catalogSelection;
    const variantId = isVariantSelection(selection) ? selection.variantRef.resourceId : undefined;
    fail(`${String(price.reason)} for ${String(variantId)}`);
    return;
  }
  if (!isFoundGroupPrice(price)) {
    return;
  }
  const catalogVariantId = price.catalogSelection.variantRef.resourceId;
  const priceGroupId = price.priceGroupSelector.priceGroupRef.resourceId;
  const { amount, currencyCode } = price.priceRevision.monetaryAmount;
  const netMinor = minorOf(amount);
  if (netMinor !== undefined && currencyCode === expectedCurrency) {
    found.set(catalogVariantId, { catalogVariantId, netMinor, priceGroupId });
  }
};

/**
 * The customer's group price of each unit, by Catalog Variant id: only Prices Pricing found in the customer's own Price
 * Group. A unit priced from the no-group Price, a guest and a session the portal does not admit get none (the shared
 * price stays). `charged` (cart quote and order): a read that fails or that Pricing could not decide fails the call,
 * so a customer is never charged a guest price in place of their own; otherwise the shared price is shown.
 */
const readGroupPrices = async (
  refs: readonly CatalogRefs[],
  scope: PriceScope,
  operation: Operation,
  charged: boolean,
  account: CustomerPriceAccountPort,
): Promise<Map<string, CustomerGroupPriceClaim>> => {
  const found = new Map<string, CustomerGroupPriceClaim>();
  // The visitor's own request (its headers make the render dynamic: a personal price is never prerendered).
  const portal = await account.requestPortal();
  if (portalCookie(portal.cookie) === "") {
    return found;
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
    let tenantId = storefrontTenant;
    if (tenantId === undefined) {
      const visitor = await account.readAccount(portal.origin, portal.cookie, { operation });
      tenantId = visitor?.tenantId;
    }
    if (tenantId === undefined) {
      return found;
    }
    storefrontTenant = tenantId;
    const readPage = async (index: number): Promise<Map<string, CustomerGroupPriceClaim>> => {
      if (index >= refs.length) {
        return found;
      }
      operation.check();
      const page = {
        channelId: scope.channelId,
        currencyCode: scope.currencyCode,
        items: refs.slice(index, index + PAGE).map((ref) => ({
          catalogSelection: {
            productRef: {
              moduleId: CATALOG_MODULE,
              resourceId: ref.catalogProductId,
              resourceType: "commerce.catalog.product",
              tenantId,
            },
            variantRef: {
              moduleId: CATALOG_MODULE,
              resourceId: ref.catalogVariantId,
              resourceType: "commerce.catalog.variant",
              tenantId,
            },
          },
          unitBasis: {
            quantity: scope.unitQuantity,
            unitRef: {
              moduleId: CATALOG_MODULE,
              resourceId: scope.unitId,
              resourceType: "commerce.catalog.product-unit",
              tenantId,
            },
          },
        })),
        marketId: scope.marketId,
      };
      const response = await account.portalRequest(
        "/catalog-page-prices",
        portal.origin,
        portal.cookie,
        page,
        undefined,
        { operation },
      );
      // The portal no longer admits the session: the visitor is a guest.
      if (response.status === 401 || response.status === 403) {
        return new Map();
      }
      if (!response.ok) {
        fail(
          `HTTP ${response.status} ${/"code":"(?<code>[\w.-]+)"/u.exec(await response.text())?.groups?.code ?? ""}`,
        );
        return found;
      }
      const body: unknown = await response.json();
      if (!isPricedPage(body)) {
        fail(String(Predicate.hasProperty(body, "_tag") ? body._tag : undefined));
        return body === null ? new Map() : found;
      }
      for (const price of body.prices) {
        if (isPriceOutcome(price)) {
          collectGroupPrice(price, scope.currencyCode, found, fail);
        }
      }
      // Do not request later pages after a denial, malformed page or failed read.
      return await readPage(index + PAGE);
    };
    return await readPage(0);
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
    return new Map();
  }
};

const customerPriceOf = (
  claim: CustomerGroupPriceClaim,
  basePriceMinor: number,
  baseTiers: readonly { priceExcludingVatMinor: number; priceMinor: number }[],
): CatalogCustomerPrice => {
  const baseNet = baseTiers.find(
    (tier) => tier.priceMinor === basePriceMinor,
  )?.priceExcludingVatMinor;
  const price: CatalogCustomerPrice = { ...claim, basePriceMinor };
  if (baseNet !== undefined) {
    price.basePriceExcludingVatMinor = baseNet;
  }
  return price;
};

const personalizedProduct = (
  product: CatalogProduct,
  prices: ReadonlyMap<string, CustomerGroupPriceClaim>,
): CatalogProduct => {
  const claim =
    product.catalogVariantId === undefined ? undefined : prices.get(product.catalogVariantId);
  if (
    claim === undefined ||
    product.vatRate === undefined ||
    (product.priceUnavailableReason ?? "") !== "" ||
    product.priceMinor <= 0
  ) {
    return product;
  }
  const gross = grossOf(claim.netMinor, product.vatRate);
  const { originalPriceMinor: _original, ...rest } = product;
  void _original;
  return {
    ...rest,
    customerPrice: customerPriceOf(claim, product.priceMinor, product.detail.priceTiers),
    detail: {
      ...product.detail,
      priceTiers: [
        {
          minimumQuantity: product.minimumQuantity,
          priceExcludingVatMinor: claim.netMinor,
          priceMinor: gross,
        },
      ],
    },
    priceMinor: gross,
  };
};

const cheapestVariant = (
  variants: readonly CatalogProductVariant[],
): CatalogProductVariant | undefined => {
  let cheapest: CatalogProductVariant | undefined;
  for (const variant of variants) {
    if (
      (variant.priceUnavailableReason ?? "") === "" &&
      variant.priceMinor > 0 &&
      (cheapest === undefined || variant.priceMinor < cheapest.priceMinor)
    ) {
      cheapest = variant;
    }
  }
  return cheapest;
};

/** The product (or its variants) at the customer's group prices; units without one are returned as they are. */
const personalized = (
  product: CatalogProduct,
  prices: ReadonlyMap<string, CustomerGroupPriceClaim>,
): CatalogProduct => {
  if (product.catalogProductId === undefined) {
    return product;
  }
  if (product.variantSummary.count === 0 && product.detail.variants.length === 0) {
    return personalizedProduct(product, prices);
  }
  let changed = false;
  const variants = product.detail.variants.map((variant) => {
    const claim =
      variant.catalogVariantId === undefined ? undefined : prices.get(variant.catalogVariantId);
    const vatRate = variant.vatRate ?? product.vatRate;
    if (
      claim === undefined ||
      vatRate === undefined ||
      (variant.priceUnavailableReason ?? "") !== "" ||
      variant.priceMinor <= 0
    ) {
      return variant;
    }
    changed = true;
    const gross = grossOf(claim.netMinor, vatRate);
    const { originalPriceMinor: _original, ...rest } = variant;
    void _original;
    return {
      ...rest,
      customerPrice: customerPriceOf(claim, variant.priceMinor, variant.priceTiers),
      priceMinor: gross,
      priceTiers: [
        {
          minimumQuantity: variant.minimumQuantity,
          priceExcludingVatMinor: claim.netMinor,
          priceMinor: gross,
        },
      ],
    };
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
    const { originalPriceMinor: _original, ...rest } = offer;
    void _original;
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
  const {
    customerPrice: _customer,
    originalPriceMinor: _original,
    searchMatch: _match,
    ...rest
  } = product;
  void _original;
  void _customer;
  void _match;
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
    priced.variantSummary = { ...product.variantSummary, minGrossPriceMinor: cheapest.priceMinor };
  }
  if (shown?.customerPrice !== undefined) {
    priced.customerPrice = shown.customerPrice;
  }
  if (searchMatch !== undefined) {
    priced.searchMatch = searchMatch;
  }
  return priced;
};

/**
 * Listing cards carry no variant records, so a Symmy-linked group's variants (and their Catalog variants) are read
 * in full for a signed-in visitor before Pricing is asked: the shared answer (`shared`: no customer prices, never
 * personalised itself). A guest reads nothing more; a failed read leaves the cards at the shared price.
 */
const withVariantRecords = async (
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
  try {
    // catalog-server lays these prices over its reads: imported here, when a page needs it.
    const { readProducts } = await import("./catalog-server");
    const full = await readProducts(
      { pageSize: groups.length, productIds: groups.map((product) => product.id) },
      "full",
      false,
      { operation, shared: true },
    );
    const details = new Map(full.products.map((product) => [product.id, product.detail]));
    return products.map((product) => {
      const detail = groups.includes(product) ? details.get(product.id) : undefined;
      return detail === undefined
        ? product
        : {
            ...product,
            detail: { ...product.detail, priceTiers: detail.priceTiers, variants: detail.variants },
          };
    });
  } catch (error) {
    operation.check();
    if (isOperationError(error)) {
      throw error;
    }
    storefrontRuntime.runSync(
      Console.error(
        `[ontos] customer group prices: variants unread (${String(error)}); shown at the shared price`,
      ),
    );
    return products;
  }
};

/**
 * The page with the signed-in customer's own group prices on its Symmy-linked units (a new page; the shared answer is
 * never changed). Only a page in the currency of the company's ERP prices is repriced.
 */
export const createCustomerPriceReader =
  (account: CustomerPriceAccountPort) =>
  async (page: ProductPage, operation: Operation, charged = false): Promise<ProductPage> => {
    if (!page.products.some((product) => product.catalogProductId !== undefined)) {
      return page;
    }
    const scope = priceScope();
    if (scope === undefined || (page.market?.currency ?? "CZK") !== scope.currencyCode) {
      return page;
    }
    const products = await withVariantRecords(page.products, operation, account);
    const refs = refsOf(products);
    if (refs.length === 0) {
      return page;
    }
    const prices = await readGroupPrices(refs, scope, operation, charged, account);
    if (prices.size === 0) {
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

export const withCustomerPrices = createCustomerPriceReader({
  portalRequest,
  readAccount,
  requestPortal,
});

/** The group price claim of one cart line, from a page read with `withCustomerPrices` (charged). */
export const groupPriceClaimOf = (
  page: ProductPage,
  line: { productId: string; variantId?: string },
): CustomerGroupPriceClaim | undefined => {
  const product = page.products.find((candidate) => candidate.id === line.productId);
  const unit =
    (line.variantId ?? "") === ""
      ? product
      : product?.detail.variants.find((variant) => variant.id === line.variantId);
  const price = unit?.customerPrice;
  return price === undefined
    ? undefined
    : {
        catalogVariantId: price.catalogVariantId,
        netMinor: price.netMinor,
        priceGroupId: price.priceGroupId,
      };
};
