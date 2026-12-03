import { Effect, Option, Schema } from "effect";
import {
  OrderCutRequestSchema,
  OrderCutSnapshotSchema,
} from "@app/merchandise/domain/merchandise-model";
import { createOperation, type OperationOptions } from "@ontos/storefront-runtime";
import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";
import { priceUnavailableText } from "@/lib/format";
import { RequestError } from "./http";
import { purchaseConstraints } from "./purchase-constraints";
import { cartLineKey, type CartState, type CartLine } from "@/features/cart/cart-state";
import { createCatalog } from "./catalog-model";
import { readCartProducts } from "./catalog-server";
import { getActiveMarket, marketReadsFor } from "./active-market";
import { hasRenderLifetime, renderOperation } from "./render-operation";
import { callAction } from "./gateway";
import { ownerIssueText, type OwnerIssue } from "./owner-issues";
import { groupPriceClaimOf } from "./customer-prices";
import type { ProductPage } from "./catalog-projection";
import { getConfig } from "./config";

const decodeCutRequest = Schema.decodeUnknownOption(OrderCutRequestSchema, {
  onExcessProperty: "error",
});
const decodeCutQuote = Schema.decodeUnknownOption(OrderCutSnapshotSchema, {
  onExcessProperty: "error",
});

export function assertCart(
  value: unknown,
  t: Dictionary = cs,
  submitting = false,
): asserts value is CartState {
  const cart = value as CartState;
  if (
    cart?.version !== 3 ||
    !Array.isArray(cart.lines) ||
    cart.lines.length < 1 ||
    cart.lines.length > 50
  )
    throw new RequestError(400, t.server.cart.invalid);
  const seen = new Set<string>();
  const { cutPilotEnabled, cutToLengthEnabled } = getConfig();
  for (const l of cart.lines) {
    if (
      typeof l !== "object" ||
      l === null ||
      "cutLengthMm" in l ||
      "pieceCount" in l ||
      "catalogSelection" in l
    )
      throw new RequestError(400, t.server.cart.invalidLine);
    if ("cut" in l) {
      const cut = Option.getOrUndefined(decodeCutRequest(l.cut));
      const offer = Option.getOrUndefined(decodeCutQuote(l.cutQuote));
      if (
        (!cutPilotEnabled && !cutToLengthEnabled) ||
        !l.variantId ||
        l.unit !== "m" ||
        cut === undefined ||
        (cut.cutLengthMm * cut.pieceCount) / 1000 !== l.quantity ||
        ((submitting || "cutQuote" in l) &&
          (offer?.cutLengthMm !== cut.cutLengthMm || offer.pieceCount !== cut.pieceCount))
      )
        throw new RequestError(400, t.server.cart.invalidLine);
    } else if ("cutQuote" in l) throw new RequestError(400, t.server.cart.invalidLine);
    const key = cartLineKey(l);
    if (
      seen.has(key) ||
      typeof l.productId !== "string" ||
      (l.variantId !== undefined && typeof l.variantId !== "string") ||
      !Number.isFinite(l.quantity) ||
      l.quantity <= 0 ||
      l.quantity > 1_000_000_000 ||
      !Number.isSafeInteger(l.priceMinor) ||
      l.priceMinor < 0
    )
      throw new RequestError(400, t.server.cart.invalidLine);
    seen.add(key);
  }
}

/** Why one cart line cannot continue. `code` mirrors the owner's storefront issue codes where one exists. */
interface QuoteLineIssue {
  productId: string;
  variantId?: string;
  code:
    | "NOT_AVAILABLE"
    | "AVAILABILITY_UNKNOWN"
    | "PRICE_UNAVAILABLE"
    | "OUT_OF_STOCK"
    | "INSUFFICIENT_STOCK"
    | "MINIMUM_QUANTITY"
    | "PACKAGE_QUANTITY"
    | "NOT_OFFERED_IN_MARKET"
    | "MARKET_UNAVAILABLE"
    | "OWNER_REJECTED";
  message: string;
  /** OUT_OF_STOCK held below one first order: the cart line names it as the product page does. */
  belowPackage?: { stockOnHand: number; firstOrderableQuantity: number; unit: string };
}

/** Totals computed by OntOS itself (PlaceStorefrontOrder dry run): the browser never recomputes VAT. */
interface QuoteTotals {
  totalMinor: number;
  totalVatMinor: number;
  netMinor: number;
  /** null = no supported shipping method chosen yet, so the totals cover goods only. */
  shippingMinor: number | null;
}

export interface CartQuote {
  cart: CartState;
  priceChanged: boolean;
  issues: string[];
  lineIssues: QuoteLineIssue[];
  canCheckout: boolean;
  totals: QuoteTotals | null;
}

const ownerShippingMethod = (deliveryId: unknown) =>
  deliveryId === "PPL" || deliveryId === "CESKA_POSTA" ? deliveryId : undefined;

const ownerCodes = new Set<QuoteLineIssue["code"]>([
  "NOT_AVAILABLE",
  "AVAILABILITY_UNKNOWN",
  "PRICE_UNAVAILABLE",
  "OUT_OF_STOCK",
  "INSUFFICIENT_STOCK",
  "MINIMUM_QUANTITY",
  "PACKAGE_QUANTITY",
  // Market orders: the product is not sold in this market, or the market has no offer configured.
  "NOT_OFFERED_IN_MARKET",
  "MARKET_UNAVAILABLE",
]);

interface OwnerDryRun {
  storefrontOrder?: {
    outcome?: string;
    totalMinor?: number;
    totalVatMinor?: number;
    shippingPriceMinor?: number;
    issues?: OwnerIssue[];
    lines?: { productId: string; variantId?: string; cut?: CartLine["cutQuote"] }[];
  };
}

/**
 * Asks OntOS to validate the exact cart without saving (PlaceStorefrontOrder dryRun): the owner checks
 * availability, quantities and prices and returns its own totals incl. VAT. Nothing is stored.
 */
async function ownerDryRun(
  cart: CartState,
  snapshot: ProductPage,
  deliveryId: unknown,
  marketId: string | undefined,
  options: OperationOptions,
) {
  const { revision } = snapshot;
  const method = ownerShippingMethod(deliveryId);
  const lines = cart.lines.map((l) => {
    // The customer's group price as this server read it from Pricing, never a price from the browser.
    const customerGroupPrice = groupPriceClaimOf(snapshot, l);
    return {
      productId: l.productId,
      ...(l.variantId ? { variantId: l.variantId } : {}),
      quantity: l.quantity,
      expectedUnitPriceMinor: l.priceMinor,
      ...(l.cut === undefined ? {} : { cut: l.cut }),
      ...(customerGroupPrice === undefined ? {} : { customerGroupPrice }),
    };
  });
  const digest = createHash("sha256")
    .update(JSON.stringify({ lines, method, revision, marketId }))
    .digest("hex")
    .slice(0, 32);
  const command = {
    _tag: "PlaceStorefrontOrder",
    dryRun: true,
    clientRequestId: `sf-quote-${digest}`,
    shippingMethod: method ?? "OSOBNI_ODBER",
    lines,
    // The owner checks the market offer and prices in the market currency.
    ...(marketId === undefined ? {} : { marketId }),
  };
  // The storefront key is admitted on merchandise's narrow storefront-order Action, not on apply-command.
  const result = (await callAction(
    "merchandise",
    "place-storefront-order",
    { command, expectedRevision: revision },
    // A dry run saves nothing, and OntOS refuses a reused key (409 action_already_committed): fresh key per check.
    `sf-quote-${randomUUID()}`,
    options,
  )) as OwnerDryRun;
  const order = result.storefrontOrder;
  if (!order || !["VALID", "REJECTED"].includes(order.outcome ?? ""))
    throw new Error("OntOS dry run returned no verdict");
  return { order, shippingIncluded: method !== undefined };
}

/** `t`: the request's dictionary (`requestDictionary`); the line issues are worded in its language. */
export async function quoteCart(
  cart: CartState,
  deliveryId?: unknown,
  t: Dictionary = cs,
  options: OperationOptions = {},
): Promise<CartQuote> {
  const standalone = options.operation === undefined && !hasRenderLifetime();
  const base =
    options.operation ?? (standalone ? Effect.runSync(createOperation()) : renderOperation());
  const operation = options.signal
    ? Effect.runSync(
        createOperation({ parent: base, signal: AbortSignal.any([base.signal, options.signal]) }),
      )
    : base;
  const lifetime = { operation };
  try {
    const messages = t.server.cart;
    const market = await getActiveMarket(marketReadsFor(operation));
    // Only products offered in this market are returned, priced in its currency (a signed-in customer's own group
    // prices included: a quote charges them).
    const snapshot = await readCartProducts(cart.lines, { ...lifetime, charged: true });
    const model = createCatalog(snapshot, { categories: [] });
    const lineIssues: QuoteLineIssue[] = [];
    let priceChanged = false;
    const lines: CartLine[] = cart.lines.map((line) => {
      const ids = {
        productId: line.productId,
        ...(line.variantId ? { variantId: line.variantId } : {}),
      };
      const p = model.getProductById(line.productId);
      const v = p?.detail.variants.find((v) => v.id === line.variantId);
      const fallbackLabel = `${line.name || messages.fallbackItem}${line.variantLabel ? ` (${line.variantLabel})` : ""}`;
      // The read carries only the cart's variants, so a group is recognised by its variant summary.
      if (!p || (line.variantId ? !v : p.variantSummary.count > 0)) {
        lineIssues.push({
          ...ids,
          code: "NOT_AVAILABLE",
          message: messages.notAvailable(fallbackLabel),
        });
        return line;
      }
      const label = v ? `${p.name} (${v.label})` : p.name;
      const item = v ?? p;
      if (item.priceUnavailableReason || item.priceMinor <= 0) {
        lineIssues.push({
          ...ids,
          code: "PRICE_UNAVAILABLE",
          message: messages.priceUnavailable(
            label,
            item.priceUnavailableReason
              ? priceUnavailableText(item.priceUnavailableReason, t, {
                  currency: market.currency,
                  locale: market.formatLocale,
                })
              : "",
          ),
        });
        return line;
      }
      const tier = [...(v?.priceTiers ?? p.detail.priceTiers)]
        .filter((t) => t.minimumQuantity <= line.quantity)
        .sort((a, b) => b.minimumQuantity - a.minimumQuantity)[0];
      const price = tier?.priceMinor ?? item.priceMinor;
      if (line.priceMinor !== price) priceChanged = true;
      if (item.availabilityUnknown)
        lineIssues.push({
          ...ids,
          code: "AVAILABILITY_UNKNOWN",
          message: messages.availabilityUnknown(label),
        });
      else if (item.stockCount <= 0)
        lineIssues.push({
          ...ids,
          code: "OUT_OF_STOCK",
          // Stock held below one first order is named, never sold: the product page's words.
          ...(item.belowPackage?.firstOrderableQuantity === undefined
            ? { message: messages.outOfStock(label) }
            : {
                message: messages.belowPackage(
                  label,
                  item.belowPackage.stockOnHand,
                  item.belowPackage.firstOrderableQuantity,
                  item.unit,
                ),
                belowPackage: {
                  stockOnHand: item.belowPackage.stockOnHand,
                  firstOrderableQuantity: item.belowPackage.firstOrderableQuantity,
                  unit: item.unit,
                },
              }),
        });
      else if (line.quantity > item.stockCount)
        lineIssues.push({
          ...ids,
          code: "INSUFFICIENT_STOCK",
          message: messages.insufficientStock(label, item.stockCount, item.unit),
        });
      if (line.quantity < item.minimumQuantity)
        lineIssues.push({
          ...ids,
          code: "MINIMUM_QUANTITY",
          message: messages.minimumQuantity(label, item.minimumQuantity, item.unit),
        });
      const step =
        item.orderQuantityMode === "MINIMUM_MULTIPLE" ? item.minimumQuantity : item.packageQuantity;
      if (step && Math.abs(line.quantity / step - Math.round(line.quantity / step)) > 0.000001)
        lineIssues.push({
          ...ids,
          code: "PACKAGE_QUANTITY",
          message: messages.packageQuantity(label, step, item.unit),
        });
      const { unitWeightKg: _clientWeight, yourPrice: _clientYours, ...verifiedLine } = line;
      // Fresh kg per sales unit from the projection (source feed index); unknown stays absent.
      const unitWeightKg = v ? v.sourceNetWeight : p.netWeight;
      return {
        ...(unitWeightKg === undefined ? {} : { unitWeightKg }),
        ...verifiedLine,
        name: p.name,
        vatRate: p.vatRate,
        slug: p.slug,
        sku: item.sku,
        unit: item.unit,
        stockCount: item.stockCount,
        ...purchaseConstraints(item.minimumQuantity, item.packageQuantity, item.orderQuantityMode),
        priceMinor: price,
        priceExcludingVatMinor: tier?.priceExcludingVatMinor,
        ...(item.customerPrice ? { yourPrice: true as const } : {}),
      };
    });
    let totals: QuoteTotals | null = null;
    if (!priceChanged && !lineIssues.length) {
      // Same lines the order will send; OntOS has the final word on availability and totals.
      const { order, shippingIncluded } = await ownerDryRun(
        cart,
        snapshot,
        deliveryId,
        market.marketId,
        lifetime,
      );
      const money = { currency: market.currency, locale: market.formatLocale };
      for (const issue of order.issues ?? []) {
        if (typeof issue !== "object" || issue === null || typeof issue.code !== "string") continue;
        // The owner's `message` is Czech: the issue is worded from its code in the request's language.
        const p = issue.productId ? model.getProductById(issue.productId) : undefined;
        const v = p?.detail.variants.find((v) => v.id === issue.variantId);
        const cartLine = cart.lines.find(
          (l) => l.productId === issue.productId && (l.variantId ?? "") === (issue.variantId ?? ""),
        );
        const item = v ?? p;
        const label = p
          ? v
            ? `${p.name} (${v.label})`
            : p.name
          : cartLine
            ? `${cartLine.name || messages.fallbackItem}${cartLine.variantLabel ? ` (${cartLine.variantLabel})` : ""}`
            : messages.fallbackItem;
        const message = ownerIssueText(
          issue,
          {
            label,
            unit: item?.unit ?? cartLine?.unit,
            minimumQuantity: item?.minimumQuantity ?? cartLine?.minimumQuantity,
            packageQuantity:
              item?.orderQuantityMode === "MINIMUM_MULTIPLE"
                ? item.minimumQuantity
                : (item?.packageQuantity ?? cartLine?.quantityStep),
          },
          t,
          money,
        );
        const code = ownerCodes.has(issue.code as QuoteLineIssue["code"])
          ? (issue.code as QuoteLineIssue["code"])
          : "OWNER_REJECTED";
        if (issue.code === "PRICE_CHANGED") priceChanged = true;
        lineIssues.push({
          productId: issue.productId ?? "",
          ...(issue.variantId ? { variantId: issue.variantId } : {}),
          code,
          message,
        });
      }
      if (order.outcome === "VALID") {
        for (const [index, line] of lines.entries()) {
          if (!line.cut) continue;
          const matched = order.lines?.find((quoted) => cartLineKey(quoted) === cartLineKey(line));
          const offer = Option.getOrUndefined(decodeCutQuote(matched?.cut));
          if (offer === undefined) {
            lineIssues.push({
              productId: line.productId,
              code: "OWNER_REJECTED",
              message: t.product.cutting.offerUnavailable,
            });
            continue;
          }
          if (
            line.cutQuote !== undefined &&
            (line.cutQuote.cuttingGrossMinor !== offer.cuttingGrossMinor ||
              line.cutQuote.materialNetMinor !== offer.materialNetMinor ||
              line.cutQuote.materialGrossMinor !== offer.materialGrossMinor)
          )
            priceChanged = true;
          lines[index] = { ...line, cutQuote: offer };
        }
      }
      if (
        order.outcome === "VALID" &&
        Number.isSafeInteger(order.totalMinor) &&
        Number.isSafeInteger(order.totalVatMinor)
      )
        totals = {
          totalMinor: order.totalMinor!,
          totalVatMinor: order.totalVatMinor!,
          netMinor: order.totalMinor! - order.totalVatMinor!,
          shippingMinor: shippingIncluded ? (order.shippingPriceMinor ?? 0) : null,
        };
    }
    const issues = lineIssues.map((issue) => issue.message);
    return {
      cart: { version: 3 as const, lines },
      priceChanged,
      issues,
      lineIssues,
      canCheckout: !priceChanged && !issues.length && totals !== null,
      totals,
    };
  } finally {
    if (operation !== base) operation.dispose();
    if (standalone) base.dispose();
  }
}
