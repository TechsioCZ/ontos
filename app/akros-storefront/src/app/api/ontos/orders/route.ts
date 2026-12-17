import { Option, Schema } from "effect";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import "server-only";
import { createHash } from "node:crypto";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import { signMockPaymentToken } from "@/ontos/mock-payment";
import {
  guard,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";
import { assertCart } from "@/ontos/quote";
import { readCartProducts, readProducts } from "@/ontos/catalog-server";
import { createCatalog } from "@/ontos/catalog-model";
import { storefrontAction } from "@/ontos/gateway";
import { portalCookie, readAccount } from "@/ontos/account";
import { readCustomerOrders } from "@/ontos/customer-orders";
import { readCheckoutOptions } from "@/ontos/checkout-options";
import { getActiveMarket, marketReadsFor } from "@/ontos/active-market";
import { ownerIssueText } from "@/ontos/owner-issues";
import type { OwnerIssue } from "@/ontos/owner-issues";
import { groupPriceClaimOf } from "@/ontos/customer-prices";
import { storefrontRuntime } from "@/ontos/runtime";
import type { CheckoutDraft } from "@/features/checkout/checkout-state";
import {
  isCheckoutDraft,
  validateAddresses,
  getDeliveryAddress,
} from "@/features/checkout/checkout-state";

const ORDER_UNCONFIRMED = "Uložení objednávky nebylo potvrzeno.";

const billingCompanyOf = (draft: CheckoutDraft) => {
  const name = draft.company.trim();
  const ico = draft.companyId.trim();
  const dic = draft.vatId.trim();
  return name || ico || dic
    ? { dic: dic || undefined, ico: ico || undefined, name: name || undefined }
    : undefined;
};

/** The shipping price and payment fee the recap showed the shopper: the only terms an order may be placed at. */
const isShownTerms = Schema.is(
  Schema.Struct({
    paymentMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    shippingMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
);
const isClientRequestId = Schema.is(Schema.String.check(Schema.isPattern(/^sf-[a-f0-9-]{36}$/u)));
const isOrderVerdict = Schema.is(
  Schema.Struct({
    issues: Schema.optional(Schema.Array(Schema.Unknown)),
    orderNumber: Schema.optional(Schema.String),
    outcome: Schema.String,
  }),
);
const confirmedOrderSchema = Schema.Struct({
  orderId: Schema.String.check(Schema.isMinLength(1)),
  orderNumber: Schema.String.check(Schema.isMinLength(1)),
  outcome: Schema.Literals(["PLACED", "REPLAYED"]),
  payment: Schema.optionalKey(
    Schema.Struct({
      method: Schema.String,
      status: Schema.optionalKey(Schema.String),
    }),
  ),
  totalMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  totalVatMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
const isConfirmedOrder = Schema.is(confirmedOrderSchema);
type ConfirmedOrder = typeof confirmedOrderSchema.Type;

const parseOrderBody = async (
  request: Request,
  t: ReturnType<typeof requestDictionary>,
  lifetime: Operation,
  options: Awaited<ReturnType<typeof readCheckoutOptions>>,
) => {
  const body = await jsonBody(request, t, lifetime);
  const { cart, clientRequestId, draft, terms } = body;
  assertCart(cart, t, true);
  if (
    !isClientRequestId(clientRequestId) ||
    !isCheckoutDraft(draft) ||
    !isShownTerms(terms) ||
    Object.keys(validateAddresses(draft)).length
  ) {
    throw new RequestError(400, t.server.orders.invalidDelivery);
  }
  const delivery = options.shippingMethods.find((method) => method.id === draft.deliveryId);
  if (delivery === undefined) {
    throw new RequestError(400, t.server.orders.invalidDelivery);
  }
  const payment = options.paymentMethods.find((method) => method.id === draft.paymentMethodId);
  if (payment === undefined) {
    throw new RequestError(400, t.server.orders.invalidPayment);
  }
  return {
    address: getDeliveryAddress(draft),
    cart,
    clientRequestId,
    delivery,
    draft,
    payment,
    terms,
  };
};

/**
 * Shipping or payment priced differently from what the shopper was shown: refused before the owner is asked, with the
 * current prices, in the owner's issue shape. The owner checks the shown shipping price again when it places the order.
 */
const changedTermsOf = (
  delivery: { priceMinor: number },
  payment: { priceMinor: number },
  terms: { paymentMinor: number; shippingMinor: number },
) => [
  ...(delivery.priceMinor === terms.shippingMinor
    ? []
    : [
        {
          code: "SHIPPING_PRICE_CHANGED",
          currentUnitPriceMinor: delivery.priceMinor,
          expectedUnitPriceMinor: terms.shippingMinor,
        },
      ]),
  ...(payment.priceMinor === terms.paymentMinor
    ? []
    : [
        {
          code: "PAYMENT_PRICE_CHANGED",
          currentUnitPriceMinor: payment.priceMinor,
          expectedUnitPriceMinor: terms.paymentMinor,
        },
      ]),
];

const onlinePaymentRedirectUrl = (
  request: Request,
  order: ConfirmedOrder,
  market: { readonly currency: "CZK" | "EUR" | "PLN" },
): string | undefined => {
  if (order.payment?.method !== "ONLINE_GATEWAY" || order.payment.status === "PAID") {
    return undefined;
  }
  const rawLocale = request.headers.get(MARKET_LOCALE_HEADER) ?? "cs";
  const locale = /^[a-z]{2,3}$/u.test(rawLocale) ? rawLocale : "cs";
  const token = signMockPaymentToken({
    currency: market.currency,
    locale,
    orderId: order.orderId,
    orderNumber: order.orderNumber,
    totalMinor: order.totalMinor,
  });
  return `/${locale}/platba/mock?token=${encodeURIComponent(token)}`;
};
const isOwnerIssue = Schema.is(Schema.JsonObject);
const ownerText = Schema.decodeUnknownOption(Schema.String);
const ownerNumber = Schema.decodeUnknownOption(Schema.Number);
// Optional owner context must not hide a rejection when malformed; keep its raw fields in the response.
const parseOwnerIssue = (issue: Schema.JsonObject): OwnerIssue => ({
  availableQuantity: Option.getOrUndefined(ownerNumber(issue.availableQuantity)),
  code: Option.getOrUndefined(ownerText(issue.code)),
  currentUnitPriceMinor: Option.getOrUndefined(ownerNumber(issue.currentUnitPriceMinor)),
  expectedUnitPriceMinor: Option.getOrUndefined(ownerNumber(issue.expectedUnitPriceMinor)),
  productId: Option.getOrUndefined(ownerText(issue.productId)),
  variantId: Option.getOrUndefined(ownerText(issue.variantId)),
});

export const GET = async (request: Request) => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers({ "cache-control": "no-store" });
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    const account = await readAccount(requestOrigin(request), request.headers.get("cookie"), {
      operation: lifetime,
      responseHeaders,
    });
    if (!account) {
      return Response.json(
        { message: t.server.orders.signIn },
        { headers: responseHeaders, status: 401 },
      );
    }
    const url = new URL(request.url);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RequestError(400, t.server.orders.invalidPage);
    }
    const result = await readCustomerOrders(
      account,
      url.searchParams.get("order") ?? undefined,
      offset,
      { operation: lifetime },
    );
    return Response.json(result, { headers: responseHeaders });
  } catch (error) {
    return problem(error, t.server.outage.orders, responseHeaders);
  } finally {
    lifetime.dispose();
  }
};
export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers({ "cache-control": "no-store" });
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    // The browser's path locale only selects the market; the owners resolve it again for this order.
    const marketReads = marketReadsFor(lifetime);
    const market = await getActiveMarket(marketReads);
    // A signed-in order is bound to the admitted portal subject and Party; without a session it is a guest order.
    const account = await readAccount(requestOrigin(request), request.headers.get("cookie"), {
      operation: lifetime,
      responseHeaders,
    });
    // Keep failure precedence: resolve the market and identity before shipping and browser input.
    const reads = { operation: lifetime };
    const options = await readCheckoutOptions(reads, marketReads);
    // Shipping configuration and admitted identity are resolved before accepting the browser payload.
    const { address, cart, clientRequestId, delivery, draft, payment, terms } =
      await parseOrderBody(request, t, lifetime, options);
    const changedTerms = changedTermsOf(delivery, payment, terms);
    if (changedTerms.length > 0) {
      return Response.json(
        { issues: changedTerms, message: t.server.orders.termsChanged },
        { headers: responseHeaders, status: 409 },
      );
    }
    // One fresh owner read: for a signed-in customer the cart's products with the customer's own group prices, read by
    // this server from Pricing for this order (never from the cart); for a guest only the aggregate revision.
    const snapshot = account
      ? await readCartProducts(cart.lines, { charged: true, ...reads })
      : await readProducts({ pageSize: 1 }, "card", true, reads);
    const priced = account ? snapshot : undefined;
    const command = {
      _tag: "PlaceStorefrontOrder",
      clientRequestId,
      marketId: market.marketId,
      // Preserve the serialized command field order: it is part of the idempotency digest.
      customerAccountId: account?.id,
      partyId: account?.partyId,
      // The contact follows the optional admitted identity in the idempotency payload.
      contact: {
        name: `${draft.billing.firstName} ${draft.billing.lastName}`,
        // Contact name precedes email in the idempotency payload.
        email: account ? account.email : draft.email.trim(),
        phone: draft.billing.phone,
      },
      // Billing follows contact in the idempotency payload.
      billingAddress: {
        city: draft.billing.city,
        country: draft.billing.country,
        postalCode: draft.billing.postalCode,
        street: draft.billing.street,
      },
      deliveryAddress: {
        city: address.city,
        country: address.country,
        postalCode: address.postalCode,
        street: address.street,
      },
      deliveryRecipient: {
        firstName: address.firstName,
        lastName: address.lastName,
        phone: address.phone,
      },
      shippingMethod: delivery.id,
      // Shipping method precedes the expected price in the idempotency payload. The price is the one the shopper was
      // shown, so the owner refuses the order (SHIPPING_PRICE_CHANGED) if it changed after this route's read.
      expectedShippingPriceMinor: terms.shippingMinor,
      lines: cart.lines.map((l) => {
        const customerGroupPrice = priced === undefined ? undefined : groupPriceClaimOf(priced, l);
        return {
          productId: l.productId,
          variantId: l.variantId === "" ? undefined : l.variantId,
          // Line fields retain the order used by existing idempotency keys.
          quantity: l.quantity,
          // The expected price and optional claim complete the serialized line.
          expectedUnitPriceMinor: l.priceMinor,
          // The group price claim follows the browser's expected price.
          customerGroupPrice,
          cut: l.cut,
          expectedCutGrossMinor: l.cutQuote?.cuttingGrossMinor,
          expectedCutMaterialNetMinor: l.cutQuote?.materialNetMinor,
          expectedCutProfile: l.cutQuote?.profile,
        };
      }),
      note: [
        draft.company,
        draft.companyId && `IČ: ${draft.companyId}`,
        draft.vatId && `DIČ: ${draft.vatId}`,
      ]
        .filter(Boolean)
        .join("; ")
        .slice(0, 1000),
      // The selected payment method follows note in the idempotency payload.
      paymentMethod: payment.id,
      // Append to the hashed payload only when supplied; never derive identifiers from the note.
      billingCompany: billingCompanyOf(draft),
    };
    const payload = { command, expectedRevision: snapshot.revision };
    const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
    // The storefront key is admitted on merchandise's narrow storefront-order Action, not on apply-command.
    const result = await storefrontAction(
      "/orders",
      payload,
      `sf-${clientRequestId}-${digest}`,
      // A signed-in order names the admitted customer: the edge admits it only for this session.
      {
        ...reads,
        shopper: {
          cookie: portalCookie(request.headers.get("cookie")),
          origin: requestOrigin(request),
        },
      },
    );
    if (!isOrderVerdict(result)) {
      throw new Error(ORDER_UNCONFIRMED);
    }
    const order = result;
    if (order.outcome === "REJECTED") {
      // The owner's messages are Czech: each issue is worded from its code in the request's language.
      const money = { currency: market.currency, locale: market.formatLocale };
      const ownerIssues = (order.issues ?? []).filter(isOwnerIssue);
      // The browser's cart line has no package: a quantity rule is named from a fresh read of the owner's units.
      const fresh = ownerIssues.some(
        (issue) => issue.code === "MINIMUM_QUANTITY" || issue.code === "PACKAGE_QUANTITY",
      )
        ? createCatalog(await readCartProducts(cart.lines, reads), {
            categories: [],
          })
        : undefined;
      const issues = ownerIssues.map((issue) => {
        const context = parseOwnerIssue(issue);
        const line = cart.lines.find(
          (l) =>
            l.productId === context.productId && (l.variantId ?? "") === (context.variantId ?? ""),
        );
        const product =
          context.productId === undefined || context.productId === ""
            ? undefined
            : fresh?.getProductById(context.productId);
        const item =
          context.variantId !== undefined && context.variantId !== ""
            ? product?.detail.variants.find((variant) => variant.id === context.variantId)
            : product;
        const lineName = line?.name ?? "";
        const name = lineName === "" ? t.server.cart.fallbackItem : lineName;
        const variantLabel = line?.variantLabel ?? "";
        const label = variantLabel === "" ? name : `${name} (${variantLabel})`;
        return {
          ...issue,
          message: ownerIssueText(
            context,
            line && {
              label,
              minimumQuantity: item?.minimumQuantity,
              packageQuantity: item?.packageQuantity,
              unit: item?.unit ?? line.unit,
            },
            t,
            money,
          ),
        };
      });
      return Response.json(
        {
          issues,
          message: issues.map((i) => i.message).join(" ") || t.server.orders.cartChanged,
        },
        { headers: responseHeaders, status: 409 },
      );
    }
    if (!isConfirmedOrder(order)) {
      throw new Error(ORDER_UNCONFIRMED);
    }
    const redirectUrl = onlinePaymentRedirectUrl(request, order, market);
    if (redirectUrl === undefined) {
      return Response.json(order, { headers: responseHeaders });
    }
    const orderJson = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.JsonObject)(order));
    if (orderJson === undefined) {
      throw new Error(ORDER_UNCONFIRMED);
    }
    return Response.json(
      { ...orderJson, paymentRedirectUrl: redirectUrl },
      { headers: responseHeaders },
    );
  } catch (error) {
    return problem(error, t.server.outage.cart, responseHeaders);
  } finally {
    lifetime.dispose();
  }
};
