import { Option, Schema } from "effect";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import "server-only";
import { createHash } from "node:crypto";
import { getBrandId } from "@/brand/market-policy";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import { placedPaymentRedirectUrl } from "@/ontos/mock-payment";
import { isConfirmedOrder } from "@/ontos/order-answer";
import {
  guard,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";
import { assertCart } from "@/ontos/quote";
import { readCartProducts, readChargedCartProducts } from "@/ontos/catalog-server";
import { createCatalog } from "@/ontos/catalog-model";
import { storefrontAction } from "@/ontos/gateway";
import { portalCookie, readAccount } from "@/ontos/account";
import { readCustomerOrders } from "@/ontos/customer-orders";
import { ShippingFromMinorSchema } from "@/ontos/cart-quote";
import { isShippingPrice, readCheckoutOffer } from "@/ontos/checkout-options";
import { isOrderFreight } from "@/ontos/checkout-response";
import { getSellingMarket, marketReadsFor } from "@/ontos/active-market";
import { isOrderMinimum, ownerIssueText } from "@/ontos/owner-issues";
import type { OwnerIssue } from "@/ontos/owner-issues";
import { dealerDiscountOf, groupPriceClaimOf } from "@/ontos/customer-prices";
import { orderPartyOf } from "@/ontos/session-company";
import { storefrontRuntime } from "@/ontos/runtime";
import type { CheckoutDraft } from "@/features/checkout/checkout-state";
import {
  isCheckoutDraft,
  validateAddresses,
  getDeliveryAddress,
  getPayment,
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

/** The shipping price, payment fee and total the recap showed the shopper: the only terms an order may be placed at. */
const isShownTerms = Schema.is(
  Schema.Struct({
    paymentMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    shippingFromMinor: Schema.optionalKey(ShippingFromMinorSchema),
    shippingMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    totalMinor: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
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

const parseOrderBody = (
  body: Schema.JsonObject,
  t: ReturnType<typeof requestDictionary>,
  options: Awaited<ReturnType<typeof readCheckoutOffer>>["options"],
  countries: readonly string[],
) => {
  const { cart, clientRequestId, draft, terms } = body;
  assertCart(cart, t, true);
  if (
    !isClientRequestId(clientRequestId) ||
    !isCheckoutDraft(draft) ||
    !isShownTerms(terms) ||
    (terms.shippingFromMinor !== undefined &&
      (!isShippingPrice(draft.deliveryId, terms.shippingMinor, terms.shippingFromMinor) ||
        terms.paymentMinor !== 0)) ||
    Object.keys(validateAddresses(draft, countries)).length
  ) {
    throw new RequestError(400, t.server.orders.invalidDelivery);
  }
  const delivery = options.shippingMethods.find((method) => method.id === draft.deliveryId);
  if (
    delivery === undefined ||
    (delivery.pickupBranches !== undefined &&
      !delivery.pickupBranches.some(({ code }) => code === draft.pickupBranch)) ||
    (delivery.pickupBranches === undefined && draft.pickupBranch !== undefined)
  ) {
    throw new RequestError(400, t.server.orders.invalidDelivery);
  }
  // Only a payment that goes with the chosen delivery (OntOS refuses any other pairing too).
  const payment = getPayment(draft, options.paymentMethods);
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
 * A signed-in cart's products with the customer's own group prices, read by this server from Pricing for this order
 * (never from the cart). Null without a portal session: a guest order claims no customer price.
 */
const readChargedLines = async (
  cookie: string,
  bodyRead: Promise<Schema.JsonObject>,
  t: ReturnType<typeof requestDictionary>,
  operation: Operation,
) => {
  if (cookie === "") {
    return null;
  }
  const { cart } = await bodyRead;
  assertCart(cart, t, true);
  return await readChargedCartProducts(cart.lines, { operation });
};

const isOwnerIssue = Schema.is(Schema.JsonObject);
const isInvalidVatId = (issue: Schema.JsonObject) =>
  issue.code === "NOT_FOUND" && issue.field === "billingCompany.dic";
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
    const reads = { operation: lifetime };
    const shopper = {
      cookie: portalCookie(request.headers.get("cookie")),
      origin: requestOrigin(request),
    };
    // Independent fresh reads run side by side; nothing is placed before every one of them is accepted below.
    const marketRead = getSellingMarket(lifetime);
    // A signed-in order is bound to the admitted portal subject and Party; without a session it is a guest order.
    const accountRead = readAccount(shopper.origin, shopper.cookie, { ...reads, responseHeaders });
    const offerRead = readCheckoutOffer(reads, marketReads);
    const bodyRead = jsonBody(request, t, lifetime);
    const chargedRead = readChargedLines(shopper.cookie, bodyRead, t, lifetime);
    await Promise.allSettled([marketRead, accountRead, offerRead, bodyRead, chargedRead]);
    // Keep failure precedence: the market and identity, then shipping, browser input and the customer's prices.
    const market = await marketRead;
    const account = await accountRead;
    const offer = await offerRead;
    const { address, cart, clientRequestId, delivery, draft, payment, terms } = parseOrderBody(
      await bodyRead,
      t,
      offer.options,
      market.countries,
    );
    // A session Commerce does not admit orders as a guest, whatever its price read answered.
    const charged = account ? await chargedRead : null;
    const priced = charged?.snapshot;
    const command = {
      _tag: "PlaceStorefrontOrder",
      clientRequestId,
      marketId: market.marketId,
      // The order lines keep the product names this market's language showed the shopper.
      locale: market.locale,
      // Preserve the serialized command field order: it is part of the idempotency digest.
      customerAccountId: account?.id,
      partyId: orderPartyOf(account),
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
      pickupBranch: draft.pickupBranch,
      shippingMethod: delivery.id,
      // Shipping method precedes the expected price in the idempotency payload. The price is the one the shopper was
      // shown: only the owner decides, after it looked up a replay of this request, and refuses another price
      // (SHIPPING_PRICE_CHANGED). This route never refuses on its own read: a lost answer's retry must reach the replay.
      expectedShippingPriceMinor: terms.shippingMinor,
      lines: cart.lines.map((l) => {
        const customerGroupPrice = priced === undefined ? undefined : groupPriceClaimOf(priced, l);
        return {
          productId: l.productId,
          variantId: l.variantId === "" ? undefined : l.variantId,
          // Line fields retain the order used by existing idempotency keys.
          quantity: l.quantity,
          // The expected net unit price (net first) and optional claim complete the serialized line.
          expectedUnitPriceMinor: l.priceExcludingVatMinor,
          // The group price claim follows the browser's expected price.
          customerGroupPrice,
          cut: l.cut,
          dealerDiscountBps: priced === undefined ? undefined : dealerDiscountOf(priced, l),
          expectedCutGrossMinor: l.cutQuote?.cuttingGrossMinor,
          expectedCutMaterialNetMinor: l.cutQuote?.materialNetMinor,
          expectedCutProfile: l.cutQuote?.profile,
        };
      }),
      // The shopper's own note; company, IČ and DIČ travel structured in `billingCompany`.
      note: draft.note.trim(),
      // The selected payment method follows note in the idempotency payload.
      paymentMethod: payment.id,
      // The payment fee the shopper was shown; the owner refuses another one (PAYMENT_PRICE_CHANGED) after its replay
      // lookup, exactly like the shipping price.
      expectedPaymentPriceMinor: terms.paymentMinor,
      // Append to the hashed payload only when supplied; never derive identifiers from the note.
      billingCompany: billingCompanyOf(draft),
      // The total the recap showed (the owner's quote, net first); the owner refuses another one (TOTAL_CHANGED).
      expectedTotalMinor: terms.totalMinor,
      // Omitted on older submissions; keep the exact replay digest and let the owner default new orders.
      shipTogether: getBrandId() === "akros" ? draft.shipTogether : undefined,
      // Only what the shopper saw, never today's offer. Append so old retries keep their original digest.
      expectedShippingFromMinor: terms.shippingFromMinor,
    };
    const payload = { command, expectedRevision: priced?.revision ?? offer.revision };
    const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
    // The storefront key is admitted on merchandise's narrow storefront-order Action, not on apply-command.
    const result = await storefrontAction(
      "/currency-aware/orders",
      payload,
      `sf-${clientRequestId}-${digest}`,
      // A signed-in order names the admitted customer: the edge admits it only for this session.
      { ...reads, shopper },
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
        (issue) =>
          (issue.code === "MINIMUM_QUANTITY" && issue.productId !== undefined) ||
          issue.code === "PACKAGE_QUANTITY",
      )
        ? createCatalog(await readCartProducts(cart.lines, reads), {
            categories: [],
          })
        : undefined;
      const issues = ownerIssues.map((issue) => {
        if (isOrderMinimum(issue)) {
          return { code: "MINIMUM_ORDER_VALUE", message: t.checkout.errors.minimumGoods };
        }
        if (isInvalidVatId(issue)) {
          return { code: "INVALID_VAT_ID", message: t.checkout.errors.invalidVatId };
        }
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
              packageQuantity: item?.quantityStep,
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
    if (
      !isConfirmedOrder(order) ||
      !isOrderFreight(order) ||
      !isShippingPrice(delivery.id, order.shippingPriceMinor, order.shippingFromMinor)
    ) {
      throw new Error(ORDER_UNCONFIRMED);
    }
    const redirectUrl = placedPaymentRedirectUrl(order, {
      currency: market.currency,
      locale: request.headers.get(MARKET_LOCALE_HEADER),
    });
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
