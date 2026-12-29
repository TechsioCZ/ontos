"use client";
import { useEffect, useRef, useState } from "react";
import StoreLink from "@/components/store-link";
import { useRouter } from "next/navigation";
import { useBrand } from "@/brand/brand-context";
import { useDictionary, useMoney, useStoreHref } from "@/ontos/market-context";
import type { CheckoutDraft, CheckoutTotals } from "@/features/checkout/checkout-state";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { Link } from "@techsio/ui-kit/atoms/link";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { useCart } from "@/features/cart/cart-provider";
import { useCheckout } from "./checkout-provider";
import type { CheckoutTerms } from "./checkout-provider";
import { formatShippingEstimate } from "./checkout-format";
import { CartItemsTable } from "./cart-items-table";
import { methodName } from "./method-name";
import { AddressText, PickupLocations } from "./address-fields";
import {
  checkoutSteps,
  orderDraft,
  getCheckoutTotals,
  getDelivery,
  getDeliveryAddress,
  getDeliveryLocation,
  getPayment,
  isPickupDelivery,
  missingPickupBranch,
  selectedBranch,
} from "@/features/checkout/checkout-state";
import { formatPrice } from "@/lib/format";
import type { MoneyFormat } from "@/lib/format";
import { useCartQuote } from "@/ontos/cart-revalidation";
import { showsAmounts, useServerTotals } from "./server-totals";
import { placedOrderHref } from "./placed-order";

const ReviewPaymentFee = ({ priceMinor, shown }: { priceMinor: number; shown: boolean }) => {
  const money = useMoney();
  if (!shown || priceMinor <= 0) {
    return null;
  }
  return <> · {formatPrice(priceMinor, money)}</>;
};

/** The new shipping price and payment fee, each next to the one the shopper accepted; the order waits for acceptance. */
const TermsChange = () => {
  const money = useMoney();
  const dictionary = useDictionary();
  const { checkout } = dictionary;
  const copy = checkout.review;
  const { acceptTerms, termsChange } = useCheckout();
  if (termsChange === null) {
    return null;
  }
  const { from, to } = termsChange;
  const price = (minor: number) =>
    minor === 0 ? checkout.delivery.free : formatPrice(minor, money);
  const shipping = (terms: CheckoutTerms) =>
    terms.shippingFromMinor === undefined
      ? price(terms.shippingMinor)
      : formatShippingEstimate(terms.shippingFromMinor, money, dictionary);
  return (
    <div className="grid gap-3" data-sf-checkout-terms-change role="alert">
      <p className="font-bold">{copy.termsTitle}</p>
      {(from.shippingMinor !== to.shippingMinor ||
        from.shippingFromMinor !== to.shippingFromMinor) && (
        <p>{copy.termsShipping(shipping(from), shipping(to))}</p>
      )}
      {from.paymentMinor !== to.paymentMinor && (
        <p>{copy.termsPayment(price(from.paymentMinor), price(to.paymentMinor))}</p>
      )}
      <Button className="w-fit" onClick={acceptTerms} severity="primary" size="sm" type="button">
        {copy.acceptTerms}
      </Button>
    </div>
  );
};

/** Where the shopper follows the order: their account, or the e-mail a guest order goes to. */
const ReviewFollowUp = () => {
  const copy = useDictionary().checkout.review;
  const { accountEmail, draft } = useCheckout();
  return (
    <StatusText size="sm">
      {accountEmail !== null && accountEmail !== ""
        ? copy.accountNote
        : copy.guestNote(draft.email)}
    </StatusText>
  );
};

const submitReview = async (
  completeOrder: () => ReturnType<ReturnType<typeof useCheckout>["completeOrder"]>,
  onPlaced: (orderId: string, redirectUrl?: string) => void,
  onSettled: () => void,
) => {
  try {
    const order = await completeOrder();
    if (order) {
      onPlaced(order.orderId, order.redirectUrl);
    }
  } catch (error) {
    globalThis.reportError(error);
  } finally {
    onSettled();
  }
};

/** The shopper's note as the order will carry it; nothing when there is none. */
const ReviewNote = ({ note, title }: { note: string; title: string }) =>
  note.trim() === "" ? null : (
    <section aria-labelledby="note-review-title" className="col-span-full">
      <h2
        className="mb-4 text-(length:--sf-checkout-heading-size) leading-(--sf-checkout-heading-leading) font-medium"
        id="note-review-title"
      >
        {title}
      </h2>
      <p className="whitespace-pre-line">{note.trim()}</p>
    </section>
  );

/** An amount the owner confirmed (now or, while it updates, last), or a dash while there is none. */
/** The review's OntOS note, naming the test card gateway only for a card payment. */
const ontosNoteOf = (
  copy: { cardNote: string; ontosNote: string },
  paymentId: string | undefined,
) => (paymentId === "ONLINE_GATEWAY" ? `${copy.ontosNote} ${copy.cardNote}` : copy.ontosNote);

const shownAmount = (shown: boolean, minor: number | null, money: MoneyFormat) =>
  shown && minor !== null ? formatPrice(minor, money) : "—";

const ReviewShippingPrice = ({ shown, totals }: { shown: boolean; totals: CheckoutTotals }) => {
  const money = useMoney();
  const dictionary = useDictionary();
  const copy = dictionary.checkout.delivery;
  if (totals.shippingFromMinor !== undefined) {
    return (
      <dd className="grid gap-2" data-sf-toptrans-estimate>
        <span className="whitespace-nowrap">
          {formatShippingEstimate(totals.shippingFromMinor, money, dictionary)}
        </span>
        <span className="text-sm">{copy.estimateNote}</span>
      </dd>
    );
  }
  return (
    <dd className="whitespace-nowrap">
      {shown && totals.shipping === 0 ? copy.free : shownAmount(shown, totals.shipping, money)}
    </dd>
  );
};

/** The pickup stores replace the customer's delivery address; a carrier keeps the delivery address. */
const ReviewDestination = ({ draft, pickup }: { draft: CheckoutDraft; pickup: boolean }) => {
  const brand = useBrand();
  const { checkout } = useDictionary();
  const copy = checkout.review;
  const { methods } = useCheckout();
  const delivery = getDelivery(draft, methods);
  const branch = selectedBranch(draft, delivery);
  if (branch) {
    return (
      <>
        <p>{branch.title}</p>
        <p>{checkout.delivery.pickupBranchNote}</p>
      </>
    );
  }
  if (missingPickupBranch(draft, delivery)) {
    return <p>{checkout.validation.pickupBranchRequired}</p>;
  }
  if (!pickup) {
    return (
      <>
        <AddressText address={getDeliveryAddress(draft)} />
        <p>{draft.email}</p>
      </>
    );
  }
  if (brand.pickupLocations.length === 0) {
    return <p>{copy.pickupFallback}</p>;
  }
  return (
    <>
      <p>{copy.pickupNote}</p>
      <PickupLocations locations={brand.pickupLocations} />
    </>
  );
};

const ReviewDestinationSection = ({ draft, pickup }: { draft: CheckoutDraft; pickup: boolean }) => {
  const brand = useBrand();
  const { checkout } = useDictionary();
  return (
    <section aria-labelledby="delivery-review-title">
      <h2
        className="mb-4 text-(length:--sf-checkout-heading-size) leading-(--sf-checkout-heading-leading) font-medium"
        id="delivery-review-title"
      >
        {pickup ? checkout.review.pickupTitle : checkout.steps.address}
      </h2>
      <ReviewDestination draft={draft} pickup={pickup} />
      {brand.id === "akros" && (
        <p>
          {draft.shipTogether === false
            ? checkout.delivery.splitAllowed
            : checkout.delivery.shipTogether}
        </p>
      )}
    </section>
  );
};

const ReviewBilling = ({ draft }: { draft: CheckoutDraft }) => {
  const { checkout } = useDictionary();
  return (
    <section aria-labelledby="billing-review-title">
      <h2
        className="mb-4 text-(length:--sf-checkout-heading-size) leading-(--sf-checkout-heading-leading) font-medium"
        id="billing-review-title"
      >
        {checkout.review.billingTitle}
      </h2>
      <AddressText address={draft.billing} />
      <div>
        <p>{draft.email}</p>
        <p>{draft.company}</p>
        {draft.companyId && <p>{checkout.address.companyIdValue(draft.companyId)}</p>}
        {draft.vatId && <p>{checkout.address.vatIdValue(draft.vatId)}</p>}
      </div>
    </section>
  );
};

export const ReviewStep = () => {
  const money = useMoney();
  const cs = useDictionary();
  const { checkout } = cs;
  const copy = checkout.review;
  const { cart } = useCart();
  const {
    completeOrder,
    draft,
    methods,
    paymentMethods,
    sending: orderInFlight,
    storageError,
    submitted,
    termsChange,
    vatIdError,
  } = useCheckout();
  const router = useRouter();
  const storeHref = useStoreHref();
  useEffect(() => {
    if (vatIdError !== undefined) {
      router.replace(storeHref(`${checkoutSteps[2].href}#checkout-vat-id`));
    }
  }, [router, storeHref, vatIdError]);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const server = useServerTotals(getCheckoutTotals(cart, draft, methods, paymentMethods));
  const { totals } = server;
  const { shippingFromMinor } = totals;
  const quote = useCartQuote();
  // The order needs the owner's quote of exactly this cart; the last confirmed amounts stay shown while it updates.
  const verified = server.status === "ready";
  const shown = showsAmounts(server.status);
  const delivery = getDelivery(draft, methods);
  const pickup = isPickupDelivery(delivery?.id);
  const payment = getPayment(draft, paymentMethods);
  const netPrice = () => {
    if (!shown) {
      return "—";
    }
    return totals.net === null ? copy.netPending : formatPrice(totals.net, money);
  };
  const vatAmount = () => {
    if (!shown) {
      return "—";
    }
    return totals.vat === null ? copy.netPending : formatPrice(totals.vat, money);
  };
  const needsBranch = missingPickupBranch(draft, delivery);
  const blockedReason = () => {
    if (needsBranch) {
      return checkout.validation.pickupBranchRequired;
    }
    if (termsChange !== null) {
      return copy.termsTitle;
    }
    return quote?.canContinue === false ? quote.blockedReason : server.note;
  };
  const blocked = needsBranch || !verified || quote?.canContinue === false || termsChange !== null;
  const disabled = sending || submitted || !cart.lines.length || blocked;
  return (
    <form
      data-sf-checkout-review
      onSubmit={(event) => {
        event.preventDefault();
        // A ref locks synchronously: a fast double/triple click never sends a second request.
        if (disabled || sendingRef.current) {
          return;
        }
        sendingRef.current = true;
        setSending(true);
        void submitReview(
          // Guard the quoted amount (goods alone while freight is provisional); the estimate is not a charge.
          async () => await completeOrder(quote?.receive, totals.total ?? undefined),
          (orderId, redirectUrl) => router.push(storeHref(placedOrderHref(orderId, redirectUrl))),
          () => {
            sendingRef.current = false;
            setSending(false);
          },
        );
      }}
    >
      <section
        aria-busy={orderInFlight}
        aria-labelledby="review-title"
        className="sf-checkout-panel sf-checkout-review-panel"
        inert={orderInFlight}
      >
        <h1 className="sf-checkout-section-heading" id="review-title">
          {checkout.steps.summary}
        </h1>
        <CartItemsTable showHeader />
        <TermsChange />
        <dl
          aria-busy={server.status === "checking" || server.status === "updating"}
          className="sf-checkout-compact-copy divide-y divide-(--color-border-primary) border-b border-(--color-border-primary)"
        >
          <div className="sf-checkout-review-detail">
            <dt className="grid gap-2">
              <span>
                {copy.deliveryMethod(
                  delivery === undefined
                    ? ""
                    : methodName(checkout.methods, "shipping", delivery.id, delivery.title),
                )}
              </span>
              {!pickup && <span>{getDeliveryLocation(draft)}</span>}
              <Link as={StoreLink} className="w-fit" href="/kosik/doprava-platba" size="current">
                {copy.changeDelivery}
              </Link>
            </dt>
            <ReviewShippingPrice shown={shown} totals={totals} />
          </div>
          <div className="sf-checkout-review-detail">
            <dt>{checkout.delivery.paymentTitle}</dt>
            <dd className="whitespace-nowrap">
              {payment === undefined
                ? checkout.delivery.noOnlinePayment
                : methodName(checkout.methods, "payment", payment.id, payment.title)}
              <ReviewPaymentFee priceMinor={totals.payment} shown={shown} />
            </dd>
          </div>
          <div className="sf-checkout-review-detail">
            <dt>{copy.netPrice}</dt>
            <dd>{netPrice()}</dd>
          </div>
          <div className="sf-checkout-review-detail">
            <dt>{checkout.summary.vat}</dt>
            <dd>{vatAmount()}</dd>
          </div>
          <div className="sf-checkout-review-detail flex-wrap">
            <dt>
              {shippingFromMinor === undefined ? copy.totalWithVat : checkout.summary.goodsWithVat}
            </dt>
            <dd
              aria-live="polite"
              className="min-w-[min(100%,8ch)] text-right text-(length:--sf-checkout-body-size) font-extrabold"
            >
              {shownAmount(shown, totals.total, money)}
            </dd>
          </div>
        </dl>
        <div className="sf-checkout-review-addresses sf-checkout-compact-copy wrap-anywhere">
          <ReviewBilling draft={draft} />
          <ReviewDestinationSection draft={draft} pickup={pickup} />
          <ReviewNote note={orderDraft(draft, cart).note} title={checkout.address.noteTitle} />
        </div>
      </section>
      <div className="sf-checkout-actions">
        <LinkButton
          as={StoreLink}
          className="sf-checkout-back"
          data-sf-checkout-action
          disabled={orderInFlight}
          href="/kosik/dodaci-udaje"
          severity="secondary"
          size="sm"
          uppercase
        >
          {copy.back}
        </LinkButton>
        <div className="sf-checkout-next sf-checkout-compact-copy">
          {storageError && (
            <StatusText role="alert" size="sm" status="error">
              {storageError}
            </StatusText>
          )}
          <Button
            aria-describedby={blocked ? "review-blocked" : undefined}
            data-sf-checkout-action
            disabled={disabled}
            severity="primary"
            size="sm"
            type="submit"
            uppercase
          >
            {sending ? copy.sending : copy.submit}
          </Button>
          {blocked && !orderInFlight && (
            <StatusText id="review-blocked" size="sm" status="error">
              {blockedReason()}
            </StatusText>
          )}
          <div className="sf-checkout-review-guidance">
            <StatusText role="note" size="sm">
              {ontosNoteOf(copy, payment?.id)}
            </StatusText>
            <ReviewFollowUp />
            <Link as={StoreLink} href="/obchodni-podminky" size="current">
              {cs.header.terms}
            </Link>
          </div>
        </div>
      </div>
    </form>
  );
};
