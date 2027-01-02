import {
  MAX_STOREFRONT_CART_LINES,
  isQuantityMultipleOf,
  isStockQuantity,
} from "@app/merchandise-storefront-contracts/order-quantity";
import { straightMetreLengthMm } from "@app/merchandise-storefront-contracts/akros-shipping";
import { getBrandId } from "@/brand/market-policy";
import {
  OrderCutRequestSchema,
  OrderCutSnapshotSchema,
  quantityTierForQuantity,
  ShippingMethodSchema,
} from "@app/merchandise-storefront-contracts/merchandise-model";
import type { ShippingMethod } from "@app/merchandise-storefront-contracts/merchandise-model";
import { cartLineKey, CartPriceGroupStampSchema, getLineTotal } from "@/features/cart/cart-state";
import { getConfig } from "./config";
import { Option, Schema } from "effect";
import { createOperation } from "@ontos/storefront-runtime";
import type { OperationOptions } from "@ontos/storefront-runtime";
import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { stdout } from "node:process";
import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";
import { priceUnavailableText } from "@/lib/format";
import type { MoneyFormat } from "@/lib/format";
import { RequestError } from "./http";
import { cartPurchaseTerms } from "./purchase-constraints";
import type { CartState, CartLine } from "@/features/cart/cart-state";
import { createCatalog } from "./catalog-model";
import { knownCartProducts, readChargedCartProducts } from "./catalog-server";
import { ShippingFromMinorSchema } from "./cart-quote";
import { isShippingPrice } from "./checkout-options";
import { hasRenderLifetime, renderOperation } from "./render-operation";
import { storefrontAction } from "./gateway";
import { isOrderMinimum, ownerIssueText } from "./owner-issues";
import type { OwnerIssue } from "./owner-issues";
import { dealerDiscountOf, groupPriceClaimOf } from "./customer-prices";
import type { ProductPage } from "./catalog-projection";
import type { CatalogProduct, CatalogProductVariant, CatalogPriceTier } from "./catalog-types";
import { timingWindowMs } from "./shopper-requests";
import { requestTraceId } from "./request-trace";
import { storefrontRuntime } from "./runtime";

const decodeCutRequest = Schema.decodeUnknownOption(OrderCutRequestSchema, {
  onExcessProperty: "error",
});
const sameCutQuote = Schema.toEquivalence(OrderCutSnapshotSchema);
const decodeCutQuote = Schema.decodeUnknownOption(OrderCutSnapshotSchema, {
  onExcessProperty: "error",
});

const isCartEnvelope = Schema.is(
  Schema.Struct({
    lines: Schema.Array(Schema.Unknown).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MAX_STOREFRONT_CART_LINES),
    ),
    version: Schema.Literal(3),
  }),
);
const isCartLine = Schema.is(
  Schema.Struct({
    cut: Schema.optionalKey(Schema.Unknown),
    cutQuote: Schema.optionalKey(Schema.Unknown),
    /** The net unit price shown (net first): the price an order is checked against. */
    priceExcludingVatMinor: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    priceGroupStamp: Schema.optionalKey(CartPriceGroupStampSchema),
    priceMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    productId: Schema.String,
    quantity: Schema.Finite.check(Schema.isGreaterThan(0), Schema.makeFilter(isStockQuantity)),
    unit: Schema.optional(Schema.String),
    variantId: Schema.optional(Schema.String),
  }),
);

const validatedLineKey = (
  line: {
    cut?: unknown;
    cutQuote?: unknown;
    productId: string;
    quantity: number;
    unit?: string;
    variantId?: string;
  },
  submitting: boolean,
  t: Dictionary,
): string => {
  if (!("cut" in line)) {
    if ("cutQuote" in line) {
      throw new RequestError(400, t.server.cart.invalidLine);
    }
    return cartLineKey({ productId: line.productId, variantId: line.variantId });
  }
  const { cutPilotEnabled, cutToLengthEnabled } = getConfig();
  const cut = Option.getOrUndefined(decodeCutRequest(line.cut));
  if (
    (!cutPilotEnabled && !cutToLengthEnabled) ||
    line.variantId === undefined ||
    line.variantId === "" ||
    line.unit !== "m" ||
    cut === undefined ||
    (cut.cutLengthMm * cut.pieceCount) / 1000 !== line.quantity
  ) {
    throw new RequestError(400, t.server.cart.invalidLine);
  }
  if (submitting || "cutQuote" in line) {
    const offer = Option.getOrUndefined(decodeCutQuote(line.cutQuote));
    if (offer?.cutLengthMm !== cut.cutLengthMm || offer.pieceCount !== cut.pieceCount) {
      throw new RequestError(400, t.server.cart.invalidLine);
    }
  }
  return cartLineKey({ cut, productId: line.productId, variantId: line.variantId });
};

/** Validate the browser cart's ordering fields; display snapshots are refreshed by the quote. */
export const assertCart: <Value>(
  value: Value,
  t?: Dictionary,
  submitting?: boolean,
) => asserts value is Value & CartState = (value, t = cs, submitting = false) => {
  if (!isCartEnvelope(value)) {
    throw new RequestError(400, t.server.cart.invalid);
  }
  const seen = new Set<string>();
  for (const line of value.lines) {
    if (
      !isCartLine(line) ||
      "cutLengthMm" in line ||
      "pieceCount" in line ||
      "catalogSelection" in line ||
      // An order states the net unit price the shopper was shown (net first); a verified line always carries it.
      (submitting && line.priceExcludingVatMinor === undefined)
    ) {
      throw new RequestError(400, t.server.cart.invalidLine);
    }
    const key = validatedLineKey(line, submitting, t);
    if (seen.has(key)) {
      throw new RequestError(400, t.server.cart.invalidLine);
    }
    seen.add(key);
  }
};

const ownerCodes = Schema.Literals([
  "NOT_AVAILABLE",
  "AVAILABILITY_UNKNOWN",
  "PRICE_UNAVAILABLE",
  "OUT_OF_STOCK",
  "INSUFFICIENT_STOCK",
  "MINIMUM_QUANTITY",
  "PACKAGE_QUANTITY",
  "NOT_OFFERED_IN_MARKET",
  "MARKET_UNAVAILABLE",
]);
const isOwnerCode = Schema.is(ownerCodes);

/** Why one cart line cannot continue. `code` mirrors the owner's storefront issue codes where one exists. */
interface QuoteLineIssue {
  /** OUT_OF_STOCK held below one first order: the cart line names it as the product page does. */
  belowPackage?: { firstOrderableQuantity: number; stockOnHand: number; unit: string };
  code: typeof ownerCodes.Type | "OWNER_REJECTED";
  message: string;
  productId: string;
  variantId?: string;
}

/** Totals computed by OntOS itself (PlaceStorefrontOrder dry run): the browser never recomputes VAT. */
interface QuoteTotals {
  netMinor: number;
  paymentMinor: number;
  shippingFromMinor?: number;
  /** null = no supported shipping method chosen yet, so the totals cover goods only. */
  shippingMinor: number | null;
  totalMinor: number;
  totalVatMinor: number;
}

export interface CartQuote {
  belowMinimum?: true;
  canCheckout: boolean;
  cart: CartState;
  issues: string[];
  lineIssues: QuoteLineIssue[];
  /** The cart asked about carries another price than `cart`, which has the current ones `totals` was computed from. */
  priceChanged: boolean;
  totals: QuoteTotals | null;
}

// Any shipping code the owner knows: a method this shop does not offer is refused by the owner's dry run, as at checkout.
const decodeShippingMethod = Schema.decodeUnknownOption(ShippingMethodSchema);
/** The edge's answer to a dry run: the storefront order result. */
const dryRunVerdict = Schema.Struct({
  issues: Schema.optional(Schema.Array(Schema.Unknown)),
  lines: Schema.optional(
    Schema.Array(
      Schema.Struct({
        cut: Schema.optional(Schema.Unknown),
        productId: Schema.String,
        variantId: Schema.optional(Schema.String),
      }),
    ),
  ),
  outcome: Schema.Literals(["VALID", "REJECTED"]),
  paymentMinor: Schema.optional(Schema.Number),
  shippingFromMinor: Schema.optionalKey(ShippingFromMinorSchema),
  shippingPriceMinor: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  totalMinor: Schema.optional(Schema.Unknown),
  totalVatMinor: Schema.optional(Schema.Unknown),
});
const decodeDryRunVerdict = Schema.decodeUnknownOption(dryRunVerdict);
const ownerIssue = Schema.Struct({
  availableQuantity: Schema.optional(Schema.Unknown),
  code: Schema.String,
  currentUnitPriceMinor: Schema.optional(Schema.Unknown),
  expectedUnitPriceMinor: Schema.optional(Schema.Unknown),
  productId: Schema.optional(Schema.Unknown),
  variantId: Schema.optional(Schema.Unknown),
});
const isOwnerIssue = Schema.is(ownerIssue);
const decodeNumber = Schema.decodeUnknownOption(Schema.Number);
const decodeString = Schema.decodeUnknownOption(Schema.String);
// An owner issue with a code always blocks checkout, even if its optional context is malformed.
const parseOwnerIssue = (issue: typeof ownerIssue.Type): OwnerIssue & { code: string } => ({
  availableQuantity: Option.getOrUndefined(decodeNumber(issue.availableQuantity)),
  code: issue.code,
  currentUnitPriceMinor: Option.getOrUndefined(decodeNumber(issue.currentUnitPriceMinor)),
  expectedUnitPriceMinor: Option.getOrUndefined(decodeNumber(issue.expectedUnitPriceMinor)),
  productId: Option.getOrUndefined(decodeString(issue.productId)),
  variantId: Option.getOrUndefined(decodeString(issue.variantId)),
});
const isSafeInteger = Schema.is(Schema.Int);

class QuoteVerdictError extends Schema.TaggedError<QuoteVerdictError>()("QuoteVerdictError", {}) {
  override readonly message = "OntOS dry run returned no verdict";
}

interface OwnerQuoteLine {
  customerGroupPrice?: NonNullable<ReturnType<typeof groupPriceClaimOf>>;
  cut?: CartLine["cut"];
  dealerDiscountBps?: number;
  expectedUnitPriceMinor: number;
  productId: string;
  quantity: number;
  variantId?: string;
}

interface OwnerQuoteCommand {
  _tag: "PlaceStorefrontOrder";
  clientRequestId: string;
  dryRun: true;
  lines: OwnerQuoteLine[];
  marketId?: string;
  paymentMethod?: QuotePaymentMethod;
  shippingMethod: string;
}
const quotePaymentMethod = Schema.Literals([
  "BANK_TRANSFER_ADVANCE",
  "CASH_ON_DELIVERY",
  "CASH_AT_STORE",
  "ONLINE_GATEWAY",
]);
type QuotePaymentMethod = typeof quotePaymentMethod.Type;
const paymentMethodDecoder = Schema.decodeUnknownOption(quotePaymentMethod);

const ownerLine = (line: CartLine, snapshot: ProductPage): OwnerQuoteLine => {
  // Only verified lines are quoted, and a verified line carries the net unit price the owner checks (net first).
  if (line.priceExcludingVatMinor === undefined) {
    throw new QuoteVerdictError();
  }
  // The customer's group price as this server read it from Pricing, never a price from the browser.
  const customerGroupPrice = groupPriceClaimOf(snapshot, line);
  const result: OwnerQuoteLine = {
    cut: line.cut,
    expectedUnitPriceMinor: line.priceExcludingVatMinor,
    productId: line.productId,
    quantity: line.quantity,
  };
  if (line.variantId !== undefined && line.variantId !== "") {
    result.variantId = line.variantId;
  }
  const bps = dealerDiscountOf(snapshot, line);
  if (bps !== undefined) {
    result.dealerDiscountBps = bps;
  }
  if (customerGroupPrice !== undefined) {
    result.customerGroupPrice = customerGroupPrice;
  }
  return result;
};

/** What the owner is asked to verify. Equal questions about a cart are equal commands. */
const dryRunCommand = (
  lines: OwnerQuoteLine[],
  method: ShippingMethod | undefined,
  paymentMethod: QuotePaymentMethod | undefined,
  marketId: string | undefined,
): OwnerQuoteCommand => {
  const digest = createHash("sha256")
    .update(JSON.stringify({ lines, marketId, method, paymentMethod }))
    .digest("hex")
    .slice(0, 32);
  const command: OwnerQuoteCommand = {
    _tag: "PlaceStorefrontOrder",
    clientRequestId: `sf-quote-${digest}`,
    dryRun: true,
    lines,
    shippingMethod: method ?? "OSOBNI_ODBER",
  };
  if (marketId !== undefined) {
    command.marketId = marketId;
  }
  // A payment is quoted only with its chosen shipping: the owner refuses a payment that does not go with it, and the
  // pickup placeholder above is no shopper's choice.
  if (paymentMethod !== undefined && method !== undefined) {
    command.paymentMethod = paymentMethod;
  }
  return command;
};

/**
 * Everything the owner's total depends on that a read of the products names. The command carries the market, delivery,
 * payment, units, quantities, cuts and net prices with the customer's group and discount; the lines their VAT rate and
 * sales unit; the read its currency and the catalog revision. The revision stands for what the read does not name:
 * shipping and payment prices, the order minimum, parcel limits and offered delivery are all kept under it.
 *
 * Not named by either read: the moment of the calculation (a VAT rate taking effect between the two, a Tax answer the
 * owner has not stored yet) and the owner's own configuration. The order itself is always computed anew.
 */
const quoteQuestion = (
  command: OwnerQuoteCommand,
  lines: readonly CartLine[],
  { money, snapshot }: { money: MoneyFormat; snapshot: ProductPage },
) => ({
  command,
  currency: money.currency,
  revision: snapshot.revision,
  units: lines.map(({ unit, vatRate }) => [unit, vatRate] as const),
});
type QuoteQuestion = ReturnType<typeof quoteQuestion>;

const samePart = <Value>(left: Value, right: Value) =>
  JSON.stringify(left) === JSON.stringify(right);

/** The parts of a question the fresh products can change, under the only names a diagnostic may give them. */
const questionParts = ({ command, currency, revision, units }: QuoteQuestion) => ({
  currency,
  customerPrice: command.lines.map((line) => [line.customerGroupPrice, line.dealerDiscountBps]),
  market: command.marketId,
  price: command.lines.map((line) => line.expectedUnitPriceMinor),
  revision,
  unit: units.map(([unit]) => unit),
  vatRate: units.map(([, vatRate]) => vatRate),
});
type MismatchCause = keyof ReturnType<typeof questionParts> | "other";
const mismatchCauses = (early: QuoteQuestion, fresh: QuoteQuestion): MismatchCause[] => {
  const before = questionParts(early);
  const after = questionParts(fresh);
  const causes = (
    ["currency", "customerPrice", "market", "price", "revision", "unit", "vatRate"] as const
  ).filter((part) => !samePart(before[part], after[part]));
  return causes.length === 0 ? ["other"] : causes;
};

/** One check's diagnostic: fixed names, counts and whole milliseconds. Never a product, a price, a revision or a shopper. */
interface QuoteFacts {
  audience: "customer" | "guest";
  /**
   * The verdict the check used: the early one, one asked without an early one, or one asked because the early question
   * was another. A refusal by the fresh products needs none; `none`: the check ended before it got that far.
   */
  decision: "corrected" | "fresh" | "none" | "products-refused" | "reused";
  /** How the early owner call stood when the check ended. */
  earlyAnswer?: "answered" | "failed" | "pending";
  /** From the start of the check to its early owner call. */
  earlyAskedAtMs?: number;
  earlyOwnerMs?: number;
  /** Only of a corrected decision. */
  mismatch?: MismatchCause[];
  /** `aborted`: the shopper left or the request's time ran out. */
  outcome: "aborted" | "completed" | "failed";
  /** Dry runs this check asked for; a renewed access token may send one of them twice. */
  ownerCalls: number;
  /** The fresh read of the products, with a customer's prices. */
  productsMs?: number;
  /** Whether the owner was asked early, or why not. `undecided`: the check ended first. */
  speculation: "asked" | "customer-price" | "products-refused" | "products-unknown" | "undecided";
  /** The identifier the owner calls of this request carry too. */
  traceId: string | null;
  /** What the shopper still waited for the verdict once the fresh products were read. */
  verdictWaitMs?: number;
}
interface QuoteTrace {
  readonly facts: QuoteFacts;
  readonly startedAt: number;
}
const startTrace = (audience: QuoteFacts["audience"]): QuoteTrace => ({
  facts: {
    audience,
    decision: "none",
    outcome: "failed",
    ownerCalls: 0,
    speculation: "undecided",
    traceId: timingWindowMs() === 0 ? null : (requestTraceId() ?? null),
  },
  startedAt: performance.now(),
});
const elapsedMs = (startedAt: number) => Math.round(performance.now() - startedAt);
/** Starts the work at once and notes how long it took, whether it succeeded or not. */
const timed = async <A>(
  work: () => Promise<A>,
  settled: (ms: number, succeeded: boolean) => void,
): Promise<A> => {
  const startedAt = performance.now();
  let succeeded = false;
  try {
    const value = await work();
    succeeded = true;
    return value;
  } finally {
    settled(elapsedMs(startedAt), succeeded);
  }
};
/** One line beside the request's own (request-trace.ts), joined by its trace identifier. */
const reportTrace = ({ facts, startedAt }: QuoteTrace, aborted: boolean) => {
  if (timingWindowMs() === 0) {
    return;
  }
  const outcome = aborted && facts.outcome === "failed" ? "aborted" : facts.outcome;
  try {
    stdout.write(
      `${JSON.stringify({ event: "storefront.quote", ...facts, outcome, totalMs: elapsedMs(startedAt) })}\n`,
    );
  } catch {
    /* Diagnostics must not change an answer. */
  }
};

/** The owner validates the exact cart and computes totals without storing an order. */
const ownerDryRun = async (
  command: OwnerQuoteCommand,
  expectedRevision: number,
  options: OperationOptions,
  { facts }: QuoteTrace,
) => {
  facts.ownerCalls += 1;
  // The storefront key is admitted on merchandise's narrow storefront-order Action, not on apply-command.
  const result = await storefrontAction(
    "/currency-aware/orders",
    // The owner answers a dry run from its catalog as it is now, whatever revision the products were read at.
    { command, expectedRevision },
    // Dry runs save nothing; OntOS refuses reused keys, so every check needs a fresh key.
    `sf-quote-${randomUUID()}`,
    options,
  );
  const verdict = decodeDryRunVerdict(result);
  if (Option.isNone(verdict)) {
    throw new QuoteVerdictError();
  }
  return verdict.value;
};

const lineIssue = (
  line: Pick<CartLine, "productId" | "variantId">,
  code: QuoteLineIssue["code"],
  message: string,
): QuoteLineIssue => {
  const issue: QuoteLineIssue = { code, message, productId: line.productId };
  if (line.variantId !== undefined && line.variantId !== "") {
    issue.variantId = line.variantId;
  }
  return issue;
};

const cartLineLabel = (line: CartLine, fallback: string): string => {
  const name = line.name || fallback;
  return line.variantLabel !== undefined && line.variantLabel !== ""
    ? `${name} (${line.variantLabel})`
    : name;
};

const stockIssues = (
  item: CatalogProduct | CatalogProductVariant,
  line: CartLine,
  label: string,
  messages: Dictionary["server"]["cart"],
): QuoteLineIssue[] => {
  if (item.availabilityUnknown === true) {
    return [lineIssue(line, "AVAILABILITY_UNKNOWN", messages.availabilityUnknown(label))];
  }
  if (line.cut === undefined && getBrandId() === "akros") {
    return [];
  }
  if (item.stockCount <= 0) {
    const issue = lineIssue(line, "OUT_OF_STOCK", messages.outOfStock(label));
    const { belowPackage } = item;
    if (belowPackage?.firstOrderableQuantity !== undefined) {
      issue.message = messages.belowPackage(
        label,
        belowPackage.stockOnHand,
        belowPackage.firstOrderableQuantity,
        item.unit,
      );
      issue.belowPackage = {
        firstOrderableQuantity: belowPackage.firstOrderableQuantity,
        stockOnHand: belowPackage.stockOnHand,
        unit: item.unit,
      };
    }
    return [issue];
  }
  if (line.quantity > item.stockCount) {
    return [
      lineIssue(
        line,
        "INSUFFICIENT_STOCK",
        messages.insufficientStock(label, item.stockCount, item.unit),
      ),
    ];
  }
  return [];
};

const quantityIssues = (
  item: CatalogProduct | CatalogProductVariant,
  line: CartLine,
  label: string,
  messages: Dictionary["server"]["cart"],
): QuoteLineIssue[] => {
  const issues: QuoteLineIssue[] = [];
  if (line.quantity < item.minimumQuantity) {
    issues.push(
      lineIssue(
        line,
        "MINIMUM_QUANTITY",
        messages.minimumQuantity(label, item.minimumQuantity, item.unit),
      ),
    );
  }
  const step = item.quantityStep;
  if (step !== undefined && step !== 0 && !isQuantityMultipleOf(line.quantity, step)) {
    issues.push(
      lineIssue(line, "PACKAGE_QUANTITY", messages.packageQuantity(label, step, item.unit)),
    );
  }
  return issues;
};

/**
 * The minimum quantity of the quantity break the line is charged at, when it is cheaper (net) than the item's base
 * tier: the cart names it ("množstevní cena od 1 000 ks"). The base tier itself is no break.
 */
export const quantityBreakOf = (
  tier: CatalogPriceTier | undefined,
  tiers: readonly CatalogPriceTier[],
): number | undefined => {
  const [base] = tiers.toSorted((left, right) => left.minimumQuantity - right.minimumQuantity);
  return tier !== undefined &&
    base !== undefined &&
    tier.minimumQuantity > base.minimumQuantity &&
    tier.priceExcludingVatMinor < base.priceExcludingVatMinor
    ? tier.minimumQuantity
    : undefined;
};

const applyCatalogMeasurements = (
  result: CartLine,
  product: CatalogProduct,
  variant: CatalogProductVariant | undefined,
) => {
  const item = variant ?? product;
  if (item.parcelWeightGrams !== undefined) {
    result.parcelWeightGrams = item.parcelWeightGrams;
  }
  const pieceLengthMm =
    item.straightMetres === true
      ? straightMetreLengthMm(result.quantity)
      : (variant?.lengthMm ?? product.lengthMm);
  const lengthMm = result.cut?.cutLengthMm ?? pieceLengthMm;
  if (lengthMm !== undefined && Number.isFinite(lengthMm) && lengthMm > 0) {
    result.lengthMm = lengthMm;
  }
  // Fresh kg per sales unit from the projection; unknown stays absent.
  const unitWeightKg = variant ? variant.sourceNetWeight : product.netWeight;
  if (unitWeightKg !== undefined) {
    result.unitWeightKg = unitWeightKg;
  }
};

const verifiedCartLine = (
  line: CartLine,
  product: CatalogProduct,
  variant: CatalogProductVariant | undefined,
  price: number,
  tier: CatalogPriceTier | undefined,
  tiers: readonly CatalogPriceTier[],
): CartLine => {
  const item = variant ?? product;
  const {
    dealerDiscount: _clientDiscount,
    priceGroupStamp: _clientStamp,
    quantityPriceFrom: _clientBreak,
    unitWeightKg: _clientWeight,
    yourPrice: _clientYours,
    ...verifiedLine
  } = line;
  const result: CartLine = {
    ...verifiedLine,
    name: product.name,
    priceExcludingVatMinor: tier?.priceExcludingVatMinor,
    priceMinor: price,
    sku: item.sku,
    slug: product.slug,
    unit: item.unit,
    vatRate: product.vatRate,
    ...cartPurchaseTerms(item, line.cut === undefined && getBrandId() === "akros"),
  };
  // Scope the opaque comparison to one linked unit, not to a customer across the catalogue.
  const variantRef = item.customerPrice?.catalogVariantId ?? item.catalogVariantId;
  if (variantRef !== undefined) {
    result.priceGroupStamp = createHash("sha256")
      .update(JSON.stringify([variantRef, item.customerPrice?.priceGroupId ?? null]))
      .digest("hex");
  }
  applyCatalogMeasurements(result, product, variant);
  if (item.customerPrice !== undefined) {
    result.yourPrice = true;
    const bps = item.customerPrice.dealerDiscountBps;
    if (bps !== undefined && tier?.beforeDiscountMinor !== undefined) {
      result.dealerDiscount = { baseNetMinor: tier.beforeDiscountMinor, bps };
    }
  }
  const breakFrom = quantityBreakOf(tier, tiers);
  if (breakFrom !== undefined) {
    result.quantityPriceFrom = breakFrom;
  }
  return result;
};

const productLabel = (
  product: CatalogProduct,
  variant: CatalogProductVariant | undefined,
): string => (variant ? `${product.name} (${variant.label})` : product.name);

const quoteLine = (
  { lengthMm: _clientLength, parcelWeightGrams: _clientParcelWeight, ...line }: CartLine,
  model: ReturnType<typeof createCatalog>,
  t: Dictionary,
  money: MoneyFormat,
) => {
  const messages = t.server.cart;
  const product = model.getProductById(line.productId);
  const variant = product?.detail.variants.find((candidate) => candidate.id === line.variantId);
  const hasVariant = line.variantId !== undefined && line.variantId !== "";
  // The read carries only the cart's variants, so a group is recognised by its variant summary.
  if (!product || (hasVariant ? !variant : product.variantSummary.count > 0)) {
    return {
      issues: [
        lineIssue(
          line,
          "NOT_AVAILABLE",
          messages.notAvailable(cartLineLabel(line, messages.fallbackItem)),
        ),
      ],
      line,
      priceChanged: false,
    };
  }
  const label = productLabel(product, variant);
  const item = variant ?? product;
  const reason = item.priceUnavailableReason ?? "";
  if (reason !== "" || item.priceMinor <= 0) {
    const detail = reason === "" ? "" : priceUnavailableText(reason, t, money);
    return {
      issues: [lineIssue(line, "PRICE_UNAVAILABLE", messages.priceUnavailable(label, detail))],
      line,
      priceChanged: false,
    };
  }
  const tiers = variant?.priceTiers ?? product.detail.priceTiers;
  const tier = quantityTierForQuantity(tiers, line.quantity);
  const price = tier?.priceMinor ?? item.priceMinor;
  const verified = verifiedCartLine(line, product, variant, price, tier, tiers);
  const groupChanged =
    line.priceGroupStamp !== undefined && line.priceGroupStamp !== verified.priceGroupStamp;
  return {
    issues: [
      ...stockIssues(item, line, label, messages),
      ...quantityIssues(item, line, label, messages),
    ],
    line: verified,
    // Net first: the net unit price is what the order is checked against; the gross shown follows it. A line priced
    // at another break of the same published tiers (its quantity changed in the cart) only moves to the break its
    // quantity reaches: the catalog price did not change. Another price group is a change only when it charges another
    // amount (its discount can change the line without changing the rounded unit price).
    priceChanged:
      (groupChanged && getLineTotal(line) !== getLineTotal(verified)) ||
      (tier === undefined
        ? line.priceExcludingVatMinor !== undefined || line.priceMinor !== price
        : !tiers.some(
            (candidate) =>
              candidate.priceExcludingVatMinor === line.priceExcludingVatMinor &&
              candidate.priceMinor === line.priceMinor,
          )),
  };
};

const ownerLineIssue = (
  issue: OwnerIssue & { code: string },
  model: ReturnType<typeof createCatalog>,
  cart: CartState,
  t: Dictionary,
  money: MoneyFormat,
): QuoteLineIssue => {
  const productId = issue.productId ?? "";
  const product = productId === "" ? undefined : model.getProductById(productId);
  const variant = product?.detail.variants.find((candidate) => candidate.id === issue.variantId);
  const cartLine = cart.lines.find(
    (candidate) =>
      candidate.productId === issue.productId &&
      (candidate.variantId ?? "") === (issue.variantId ?? ""),
  );
  const item = variant ?? product;
  let label = t.server.cart.fallbackItem;
  if (product) {
    label = productLabel(product, variant);
  } else if (cartLine) {
    label = cartLineLabel(cartLine, label);
  }
  // The owner's message is Czech; only its code and structured fields determine the localized text.
  const message = ownerIssueText(
    issue,
    {
      label,
      minimumQuantity: item?.minimumQuantity ?? cartLine?.minimumQuantity,
      packageQuantity: item?.quantityStep ?? cartLine?.quantityStep,
      unit: item?.unit ?? cartLine?.unit,
    },
    t,
    money,
  );
  return lineIssue(
    { productId: issue.productId ?? "", variantId: issue.variantId },
    isOwnerCode(issue.code) ? issue.code : "OWNER_REJECTED",
    message,
  );
};

const applyCutOffers = (
  lines: CartLine[],
  offers: NonNullable<typeof dryRunVerdict.Type.lines>,
  issues: QuoteLineIssue[],
  t: Dictionary,
): boolean => {
  let priceChanged = false;
  for (const [index, line] of lines.entries()) {
    if (line.cut === undefined) {
      continue;
    }
    const match = offers.find((quoted) => {
      const offer = Option.getOrUndefined(decodeCutQuote(quoted.cut));
      return (
        offer !== undefined &&
        cartLineKey({
          cut: offer,
          productId: quoted.productId,
          variantId: quoted.variantId,
        }) === cartLineKey(line)
      );
    });
    const offer = Option.getOrUndefined(decodeCutQuote(match?.cut));
    if (offer === undefined) {
      issues.push(lineIssue(line, "OWNER_REJECTED", t.product.cutting.offerUnavailable));
    } else {
      if (line.cutQuote !== undefined && !sameCutQuote(line.cutQuote, offer)) {
        priceChanged = true;
      }
      lines[index] = { ...line, cutQuote: offer };
    }
  }
  return priceChanged;
};

const quoteTotals = (
  order: typeof dryRunVerdict.Type,
  method: ShippingMethod | undefined,
  paymentMethod: QuotePaymentMethod | undefined,
  belowMinimum: boolean,
): QuoteTotals | null => {
  const { totalMinor, totalVatMinor } = order;
  const paymentMinor = order.paymentMinor ?? 0;
  if (
    (order.outcome !== "VALID" && !belowMinimum) ||
    !isSafeInteger(totalMinor) ||
    !isSafeInteger(totalVatMinor) ||
    !isSafeInteger(paymentMinor)
  ) {
    return null;
  }
  if (
    !isShippingPrice(method, order.shippingPriceMinor, order.shippingFromMinor) ||
    (order.shippingFromMinor !== undefined &&
      (paymentMethod === "ONLINE_GATEWAY" || paymentMinor !== 0))
  ) {
    throw new QuoteVerdictError();
  }
  const totals = {
    netMinor: totalMinor - totalVatMinor,
    paymentMinor,
    shippingMinor: method === undefined ? null : (order.shippingPriceMinor ?? 0),
    totalMinor,
    totalVatMinor,
  };
  return order.shippingFromMinor === undefined
    ? totals
    : { ...totals, shippingFromMinor: order.shippingFromMinor };
};

/** A refusal solely for order value must not prevent adding the next item to a verified basket. */
const evaluateOrder = (
  order: typeof dryRunVerdict.Type,
  method: ShippingMethod | undefined,
  paymentMethod: QuotePaymentMethod | undefined,
  model: ReturnType<typeof createCatalog>,
  cart: CartState,
  t: Dictionary,
  money: MoneyFormat,
) => {
  const issues = order.issues ?? [];
  const belowMinimum =
    order.outcome === "REJECTED" &&
    issues.length === 1 &&
    isOrderMinimum(issues[0]) &&
    getBrandId() === "akros";
  const lineIssues: QuoteLineIssue[] = [];
  let priceChanged = false;
  for (const issue of issues) {
    if (!belowMinimum && isOwnerIssue(issue)) {
      lineIssues.push(ownerLineIssue(parseOwnerIssue(issue), model, cart, t, money));
      priceChanged ||= issue.code === "PRICE_CHANGED";
    }
  }
  if (order.outcome === "VALID" || belowMinimum) {
    priceChanged = applyCutOffers(cart.lines, order.lines ?? [], lineIssues, t) || priceChanged;
  }
  return {
    belowMinimum,
    lineIssues,
    priceChanged,
    totals: quoteTotals(order, method, paymentMethod, belowMinimum),
  };
};

/**
 * Asks the owner about the cart beside the fresh read of its products, when the public products this process has read
 * before raise no objection to it. They only let the question be asked sooner: the verdict is the owner's current one,
 * and the check takes it only when the fresh products and prices lead to the very same question (`quoteQuestion`). A
 * line with a customer price waits for that price.
 */
const askEarlyDryRun = async (
  cart: CartState,
  method: ShippingMethod | undefined,
  paymentMethod: QuotePaymentMethod | undefined,
  t: Dictionary,
  options: OperationOptions,
  trace: QuoteTrace,
) => {
  const { facts, startedAt } = trace;
  if (cart.lines.some((line) => line.yourPrice === true)) {
    facts.speculation = "customer-price";
    return null;
  }
  const known = await knownCartProducts(cart.lines, options);
  if (known === null) {
    facts.speculation = "products-unknown";
    return null;
  }
  const model = createCatalog(known.snapshot, { categories: [] });
  const quoted = cart.lines.map((line) => quoteLine(line, model, t, known.money));
  if (quoted.some(({ issues, priceChanged }) => priceChanged || issues.length > 0)) {
    facts.speculation = "products-refused";
    return null;
  }
  const command = dryRunCommand(
    quoted.map(({ line }) => ownerLine(line, known.snapshot)),
    method,
    paymentMethod,
    known.marketId,
  );
  facts.speculation = "asked";
  facts.earlyAnswer = "pending";
  facts.earlyAskedAtMs = elapsedMs(startedAt);
  const answer = timed(
    async () => await ownerDryRun(command, known.snapshot.revision, options, trace),
    (ms, succeeded) => {
      facts.earlyAnswer = succeeded ? "answered" : "failed";
      facts.earlyOwnerMs = ms;
    },
  );
  // A failure counts only where the answer is used: the fresh products may ask something else.
  void Promise.allSettled([answer]);
  return {
    answer,
    asked: quoteQuestion(
      command,
      quoted.map(({ line }) => line),
      known,
    ),
  };
};

/** The early verdict when it answers this very question; otherwise the owner is asked it now. */
const currentVerdict = async (
  early: Awaited<ReturnType<typeof askEarlyDryRun>>,
  question: QuoteQuestion,
  options: OperationOptions,
  trace: QuoteTrace,
) => {
  const { facts } = trace;
  if (early === null) {
    facts.decision = "fresh";
  } else if (samePart(early.asked, question)) {
    facts.decision = "reused";
    return await early.answer;
  } else {
    facts.decision = "corrected";
    if (timingWindowMs() > 0) {
      facts.mismatch = mismatchCauses(early.asked, question);
    }
  }
  return await ownerDryRun(question.command, question.revision, options, trace);
};

type QuoteOptions = OperationOptions & {
  /** The cart is a signed-in customer's: a session refused while pricing it fails the check. */
  customer?: boolean;
};

/** A refused session is priced as a guest's: never the total of a customer's cart. */
const assertAdmitted = (
  { sessionRefused }: ProductPage,
  { customer = false }: QuoteOptions,
  t: Dictionary,
) => {
  if (customer && sessionRefused === true) {
    throw new RequestError(401, t.server.orders.signIn);
  }
};

/** `t`: the request's dictionary; the line issues are worded in its language. */
export const quoteCart = async <DeliveryId>(
  cart: CartState,
  deliveryId?: DeliveryId,
  t: Dictionary = cs,
  options: QuoteOptions = {},
  paymentMethodId?: string,
): Promise<CartQuote> => {
  const standalone = options.operation === undefined && !hasRenderLifetime();
  const base =
    options.operation ??
    (standalone ? storefrontRuntime.runSync(createOperation()) : renderOperation());
  const operation = options.signal
    ? storefrontRuntime.runSync(
        createOperation({ parent: base, signal: AbortSignal.any([base.signal, options.signal]) }),
      )
    : base;
  const lifetime = { operation };
  const trace = startTrace(options.customer === true ? "customer" : "guest");
  const { facts } = trace;
  try {
    const method = Option.getOrUndefined(decodeShippingMethod(deliveryId));
    const paymentMethod = Option.getOrUndefined(paymentMethodDecoder(paymentMethodId));
    const [{ marketId, money, snapshot }, early] = await Promise.all([
      timed(
        async () => await readChargedCartProducts(cart.lines, lifetime),
        (ms) => {
          facts.productsMs = ms;
        },
      ),
      askEarlyDryRun(cart, method, paymentMethod, t, lifetime, trace),
    ]);
    assertAdmitted(snapshot, options, t);
    const model = createCatalog(snapshot, { categories: [] });
    const quoted = cart.lines.map((line) => quoteLine(line, model, t, money));
    const lineIssues = quoted.flatMap((line) => line.issues);
    const lines = quoted.map((line) => line.line);
    let priceChanged = quoted.some((line) => line.priceChanged);
    let totals: QuoteTotals | null = null;
    let belowMinimum = false;
    if (lineIssues.length > 0) {
      facts.decision = "products-refused";
    } else {
      // Same lines the order will send; OntOS has the final word on availability and totals.
      // The repriced lines: the owner checks the price each line is charged at its quantity.
      const command = dryRunCommand(
        lines.map((line) => ownerLine(line, snapshot)),
        method,
        paymentMethod,
        marketId,
      );
      const question = quoteQuestion(command, lines, { money, snapshot });
      const order = await timed(
        async () => await currentVerdict(early, question, lifetime, trace),
        (ms) => {
          facts.verdictWaitMs = ms;
        },
      );
      const verdict = evaluateOrder(
        order,
        method,
        paymentMethod,
        model,
        { lines, version: 3 },
        t,
        money,
      );
      lineIssues.push(...verdict.lineIssues);
      priceChanged ||= verdict.priceChanged;
      ({ belowMinimum, totals } = verdict);
    }
    const issues = lineIssues.map((issue) => issue.message);
    if (belowMinimum) {
      issues.push(t.checkout.errors.minimumGoods);
    }
    const result: CartQuote = {
      canCheckout: issues.length === 0 && totals !== null,
      cart: { lines, version: 3 },
      issues,
      lineIssues,
      priceChanged,
      totals,
    };
    if (belowMinimum && totals !== null && lineIssues.length === 0) {
      result.belowMinimum = true;
    }
    facts.outcome = "completed";
    return result;
  } finally {
    reportTrace(trace, operation.signal.aborted);
    if (operation !== base) {
      operation.dispose();
    }
    if (standalone) {
      base.dispose();
    }
  }
};
