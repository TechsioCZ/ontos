"use client";

import NextLink from "next/link";
import { useRouter } from "next/navigation";
import { useContext, useEffect, useRef, useState } from "react";
import { Badge } from "@techsio/ui-kit/atoms/badge";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import type { Dictionary } from "@/i18n";
import type { CheckoutOptions } from "@/ontos/checkout-server";
import { customerOrdersHref } from "@/ontos/customer-orders-client";
import type { CheckoutLockManager } from "./checkout-guard";
import { CheckoutFields } from "./checkout-fields";
import { useCheckoutShippingDraft } from "./checkout-draft";
import { CheckoutItems, CheckoutShipping, CheckoutTotals } from "./checkout-panels";
import { EmptyCartView } from "./empty-cart-view";
import { CheckoutQuoteCacheContext, useCartQuoteRequest } from "./use-cart-quote";
import { requestForCart } from "./cart-quote-request";
import { displayedCartQuote, verifiedCartQuote } from "./cart-quote-state";
import { CartQuoteFeedback } from "./cart-quote-feedback";
import { useCheckout } from "./use-checkout";
import { useCheckoutFormValidity } from "./use-checkout-form-validity";

const dateFormatters = {
  cs: new Intl.DateTimeFormat("cs", { dateStyle: "long", timeStyle: "short" }),
  en: new Intl.DateTimeFormat("en", { dateStyle: "long", timeStyle: "short" }),
};
const receiptDate = (value: string | null | undefined, locale: string) => {
  const milliseconds = value === null || value === undefined ? Number.NaN : Date.parse(value);
  return Number.isFinite(milliseconds)
    ? dateFormatters[locale === "en" ? "en" : "cs"].format(milliseconds)
    : null;
};
type ReadyOptions = Extract<CheckoutOptions, { state: "ready" }>;
type Checkout = ReturnType<typeof useCheckout>;
const noticeText = (checkout: Checkout, d: Dictionary) => {
  if (checkout.notice === "cart-preserved") {
    return d.checkout.cartPreserved;
  }
  if (checkout.notice === "scope-mismatch") {
    return d.checkout.scopeMismatch;
  }
  if (checkout.notice === "invalid" && checkout.quote?.outcome === "REJECTED") {
    return d.checkout.rejected;
  }
  if (checkout.notice !== null) {
    return d.checkout[checkout.notice];
  }
  if (checkout.progress !== "idle") {
    return "";
  }
  if (checkout.receipt !== null) {
    return "";
  }
  if (checkout.guarded) {
    return d.checkout.uncertain;
  }
  if (checkout.quote?.outcome === "REJECTED") {
    return d.checkout.rejected;
  }
  return "";
};
const noticeStatus = (checkout: Checkout) =>
  checkout.notice === "uncertain" ||
  checkout.notice === "cart-preserved" ||
  (checkout.notice === null && checkout.guarded)
    ? "warning"
    : "error";

const ReceiptHeader = ({
  checkout,
  dictionary: d,
  locale,
  result,
}: {
  checkout: Checkout;
  dictionary: Dictionary;
  locale: string;
  result: NonNullable<Checkout["receipt"]>;
}) => {
  const { receipt } = result;
  const date = receiptDate(receipt?.createdAt, locale);
  return (
    <section className="flex flex-col gap-3 rounded-xs border border-border-secondary p-4">
      <div className="flex flex-col items-start gap-2 sm:flex-row sm:justify-between">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 className="text-xl font-bold wrap-break-word">
            {d.accountPage.orderNumber} {result.orderNumber}
          </h2>
          {date !== null && <p className="text-sm leading-normal text-fg-secondary">{date}</p>}
        </div>
        {result.status !== null && (
          <Badge severity={result.status === "CANCELLED" ? "danger" : "info"} size="md">
            {d.checkout.statuses[result.status]}
          </Badge>
        )}
      </div>
      {receipt?.contact !== null && receipt?.contact !== undefined && (
        <p className="text-sm leading-normal text-fg-secondary">
          {d.checkout.email}: {receipt.contact.email}
        </p>
      )}
      {(receipt === null || receipt === undefined) && checkout.progress !== "recovery" && (
        <div>
          <Button
            appearance="outline"
            disabled={checkout.progress !== "idle" || !checkout.sessionReady}
            onClick={() => checkout.recover()}
            severity="secondary"
            size="sm"
          >
            {d.checkout.loadReceipt}
          </Button>
        </div>
      )}
    </section>
  );
};
const checkoutNeedsBackLink = (checkout: Checkout) =>
  checkout.cart === null ||
  checkout.cart.entries.length === 0 ||
  checkout.guarded ||
  checkout.notice === "storage";

/** Navigation must not wait for receipt enrichment; a later filled cart resolves its confirmed guard. */
const ConfirmedCheckoutActions = ({
  admitted,
  dictionary: d,
  locale,
}: {
  admitted: boolean;
  dictionary: Dictionary;
  locale: string;
}) => {
  const home = `/${locale}`;
  return (
    <div className={admitted ? "grid gap-3 n1-compact:grid-cols-2" : "grid gap-3"}>
      <LinkButton appearance="solid" as={NextLink} block href={home} severity="secondary" size="md">
        {d.shopping.backHome}
      </LinkButton>
      {admitted && (
        <LinkButton
          appearance="solid"
          as={NextLink}
          block
          href={customerOrdersHref(locale)}
          prefetch
          severity="primary"
          size="md"
        >
          {d.accountPage.myOrders}
        </LinkButton>
      )}
    </div>
  );
};

const ConfirmedCheckout = ({
  checkout,
  dictionary: d,
  locale,
  options,
}: {
  checkout: Checkout;
  dictionary: Dictionary;
  locale: string;
  options: ReadyOptions;
}) => {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const result = checkout.receipt;
  if (result === null) {
    return null;
  }
  const { receipt } = result;
  const shipping = options.shippingMethods.find((method) => method.id === receipt?.shippingMethod);
  const notice = noticeText(checkout, d);
  return (
    <article className="mx-auto flex w-full max-w-n1-product-content flex-col items-center gap-5 p-5">
      <div
        aria-live="polite"
        className="flex w-full flex-col gap-1 rounded-xs border border-border-success bg-bg-success/15 p-4"
      >
        <h1 className="text-lg font-semibold leading-7" ref={heading} tabIndex={-1}>
          {checkout.restoredReceipt ? d.checkout.previousOrder : d.checkout.confirmed}
        </h1>
        <p className="text-sm text-fg-secondary">
          {checkout.restoredReceipt ? d.checkout.previousOrderDescription : d.checkout.thankYou}
        </p>
        {checkout.cart !== null && checkout.cart.entries.length > 0 && (
          <div className="mt-2">
            <Button
              appearance="solid"
              disabled={checkout.progress !== "idle" || !checkout.sessionReady}
              onClick={() => checkout.dismiss()}
              severity="primary"
              size="md"
            >
              {d.checkout.continueWithCart}
            </Button>
          </div>
        )}
      </div>
      <div className="flex w-full max-w-3xl flex-col gap-5">
        <ReceiptHeader checkout={checkout} dictionary={d} locale={locale} result={result} />
        <section className="flex flex-col gap-4 rounded-xs border border-border-secondary p-4">
          <h2 className="text-lg leading-n1-copy font-semibold">{d.checkout.orderItems}</h2>
          <CheckoutItems
            currency={result.scope.currency}
            dictionary={d}
            entries={checkout.receiptEntries}
            imageHosts={checkout.cart?.imageHosts ?? []}
            locale={locale}
            presentation="receipt"
            result={result}
          />
        </section>
        {receipt?.deliveryAddress !== null && receipt?.deliveryAddress !== undefined && (
          <section className="flex flex-col gap-4 rounded-xs border border-border-secondary p-4">
            <h2 className="text-lg leading-n1-copy font-semibold">{d.checkout.deliveryAddress}</h2>
            <div className="text-sm leading-normal text-fg-secondary">
              {receipt.contact !== null && <p>{receipt.contact.name}</p>}
              <p>{receipt.deliveryAddress.street}</p>
              <p>
                {receipt.deliveryAddress.city}, {receipt.deliveryAddress.postalCode}
              </p>
              <p>{receipt.deliveryAddress.country}</p>
            </div>
          </section>
        )}
        {shipping !== undefined && (
          <section className="flex flex-col gap-4 rounded-xs border border-border-secondary p-4">
            <h2 className="text-lg leading-n1-copy font-semibold">{d.checkout.shipping}</h2>
            <p className="text-sm leading-normal text-fg-secondary">{shipping.title}</p>
          </section>
        )}
        <section className="n1-confirmation-totals flex flex-col gap-4 rounded-xs border border-border-secondary p-4">
          <h2 className="text-lg leading-n1-copy font-semibold">{d.checkout.priceSummary}</h2>
          <CheckoutTotals
            actions={
              <ConfirmedCheckoutActions
                admitted={checkout.ordersAvailable}
                dictionary={d}
                locale={locale}
              />
            }
            currency={result.scope.currency}
            dictionary={d}
            locale={locale}
            result={result}
          />
        </section>
        {notice !== "" && (
          <StatusText align="start" showIcon status={noticeStatus(checkout)}>
            {notice}
          </StatusText>
        )}
      </div>
    </article>
  );
};

const CheckoutActions = ({
  checkout,
  dictionary: d,
  disabled,
  locale,
}: {
  checkout: Checkout;
  dictionary: Dictionary;
  disabled: boolean;
  locale: string;
}) => {
  const pending = checkout.progress !== "idle";
  const pendingLabel = checkout.progress === "place" ? d.checkout.sending : d.checkout.checking;
  const pendingShortLabel =
    checkout.progress === "place" ? d.checkout.sendingShort : d.checkout.checkingShort;
  const actionLabel = d.checkout.confirm;
  const submit = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const wasPending = useRef(pending);
  useEffect(() => {
    const completed = wasPending.current && !pending;
    wasPending.current = pending;
    if (!completed) {
      return;
    }
    const requested = restoreFocus.current;
    restoreFocus.current = false;
    const button = submit.current;
    if (
      requested &&
      button !== null &&
      button.isConnected &&
      !button.disabled &&
      document.activeElement === document.body
    ) {
      button.focus();
    }
  }, [pending]);
  return (
    <div className="grid grid-cols-2 gap-2">
      {pending ? (
        <Button appearance="solid" block disabled severity="secondary" size="md" type="button">
          {d.checkout.back}
        </Button>
      ) : (
        <LinkButton
          appearance="solid"
          as={NextLink}
          block
          href={`/${locale}/kosik`}
          severity="secondary"
          size="md"
        >
          {d.checkout.back}
        </LinkButton>
      )}
      <Button
        appearance="solid"
        aria-busy={pending}
        aria-label={pending ? pendingLabel : actionLabel}
        block
        disabled={disabled || pending || !checkout.guardLoaded || !checkout.sessionReady}
        isLoading={pending}
        onClick={() => {
          restoreFocus.current = submit.current?.form?.contains(document.activeElement) ?? false;
        }}
        ref={submit}
        severity="secondary"
        size="md"
        type="submit"
      >
        {pending && (
          <>
            <span className="xl:hidden">{pendingShortLabel}</span>
            <span className="hidden xl:inline">{pendingLabel}</span>
          </>
        )}
        {!pending && d.checkout.confirm}
      </Button>
    </div>
  );
};

const useCheckoutPricing = (
  checkout: Checkout,
  method: ReadyOptions["shippingMethods"][number] | undefined,
  locale: string,
) => {
  const cartRequest = requestForCart(checkout.cart, locale, false);
  const request =
    cartRequest === null || method === undefined
      ? null
      : {
          ...cartRequest,
          shipping: { expectedPriceMinor: method.priceMinor, method: method.id },
        };
  const retained = useContext(CheckoutQuoteCacheContext);
  const { quote: preview } = useCartQuoteRequest(request, retained);
  const rejected = checkout.quote?.outcome === "REJECTED";
  const handleEdit = () => {
    if (rejected) {
      preview.verify();
    }
    checkout.handleEdit();
  };
  return {
    checkingPrice: request !== null && (preview.state === "idle" || preview.state === "pending"),
    handleEdit,
    preview,
    totals: checkout.quote ?? displayedCartQuote(preview, false),
    verified: !rejected && verifiedCartQuote(preview, false) !== null,
  };
};

const ReadyCheckout = ({
  dictionary: d,
  locale,
  locks,
  options,
}: {
  dictionary: Dictionary;
  locale: string;
  locks?: CheckoutLockManager | undefined;
  options: ReadyOptions;
}) => {
  const checkout = useCheckout(options, locale, locks);
  const [form, setForm] = useState<HTMLFormElement | null>(null);
  const formValid = useCheckoutFormValidity(form);
  const { setShippingId, shippingId } = useCheckoutShippingDraft(
    options,
    checkout.receipt !== null,
  );
  const method = options.shippingMethods.find((item) => item.id === shippingId);
  const pricing = useCheckoutPricing(checkout, method, locale);
  const { verify: handlePreviewRetry } = pricing.preview;
  const canSubmit = formValid && options.countryCodes.length > 0 && pricing.verified;
  const pending = checkout.progress !== "idle";
  const notice = noticeText(checkout, d);
  if (checkout.receipt !== null) {
    return (
      <ConfirmedCheckout checkout={checkout} dictionary={d} locale={locale} options={options} />
    );
  }
  let body;
  if (checkout.cart?.loaded !== true) {
    body = <output>{d.shopping.loading}</output>;
  } else if (checkout.guarded) {
    body = (
      <div className="flex flex-col items-start gap-4">
        {notice !== "" && (
          <StatusText align="start" showIcon status={noticeStatus(checkout)}>
            {notice}
          </StatusText>
        )}
        <Button
          appearance="solid"
          disabled={pending}
          isLoading={pending}
          loadingText={d.checkout.checking}
          onClick={() => checkout.recover()}
          severity="secondary"
          size="md"
        >
          {d.checkout.checkResult}
        </Button>
      </div>
    );
  } else if (checkout.cart.error || checkout.notice === "storage") {
    body = (
      <StatusText align="start" showIcon status="error">
        {d.checkout.storage}
      </StatusText>
    );
  } else if (checkout.cart.scope === null) {
    body = (
      <StatusText align="start" showIcon status="error">
        {d.checkout.scopeMismatch}
      </StatusText>
    );
  } else if (checkout.cart.entries.length === 0) {
    if (checkout.guardLoaded) {
      return <EmptyCartView dictionary={d} locale={locale} />;
    }
    body = <output>{d.shopping.loading}</output>;
  } else {
    body = (
      <form
        action="/api/checkout"
        method="post"
        onInvalidCapture={(event) => {
          event.preventDefault();
          event.currentTarget
            .querySelector<HTMLInputElement | HTMLSelectElement>("input:invalid, select:invalid")
            ?.focus();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) {
            checkout.submit(new FormData(event.currentTarget), method);
          }
        }}
        ref={setForm}
      >
        <noscript>
          <p>{d.auth.javascriptRequired}</p>
        </noscript>
        <div className="grid min-w-0 items-start gap-8 md:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-5">
            <CheckoutFields
              countryCodes={options.countryCodes}
              dictionary={d}
              disabled={pending}
              locale={locale}
              onEdit={pricing.handleEdit}
            />
            <CheckoutShipping
              dictionary={d}
              disabled={pending}
              locale={locale}
              onChange={(value) => {
                setShippingId(value);
                pricing.handleEdit();
              }}
              options={options}
              value={shippingId}
            />
            <section className="flex flex-col gap-4 rounded-xs border border-border-secondary bg-fill-surface p-4">
              <h2 className="text-lg font-semibold">{d.payment}</h2>
              <p className="text-sm text-fg-secondary">{d.checkout.paymentNote}</p>
            </section>
            {options.countryCodes.length === 0 && <p role="alert">{d.checkout.noCountries}</p>}
          </div>
          <section className="n1-checkout-totals flex min-w-0 flex-col gap-4 rounded-xs border border-border-secondary bg-fill-surface p-4">
            <h2 className="text-lg font-semibold">{d.checkout.summary}</h2>
            <CheckoutItems
              currency={options.scope.currency}
              dictionary={d}
              entries={checkout.cart.entries}
              imageHosts={checkout.cart.imageHosts}
              locale={locale}
              priceConfirmed={pricing.totals?.outcome === "VALID"}
              result={checkout.quote}
            />
            <hr className="border-0 border-t border-border-secondary" />
            {pricing.checkingPrice && (
              <output aria-live="polite">{d.checkout.checkingPrice}</output>
            )}
            <CartQuoteFeedback
              dictionary={d}
              invalid={checkout.quote !== null}
              onRetry={handlePreviewRetry}
              quote={pricing.preview}
              retryDisabled={pending}
            />
            <CheckoutTotals
              actions={
                <CheckoutActions
                  checkout={checkout}
                  dictionary={d}
                  disabled={!canSubmit}
                  locale={locale}
                />
              }
              currency={options.scope.currency}
              dictionary={d}
              locale={locale}
              result={pricing.totals}
            />
            {notice !== "" && (
              <StatusText align="start" showIcon status={noticeStatus(checkout)}>
                {notice}
              </StatusText>
            )}
          </section>
        </div>
      </form>
    );
  }
  return (
    <article className="mx-auto w-full max-w-n1-product-content p-5">
      <h1 className="mb-5 text-2xl leading-normal font-bold">{d.checkout.heading}</h1>
      {body}
      {checkoutNeedsBackLink(checkout) && (
        <div className="mt-5">
          <LinkButton
            appearance="outline"
            as={NextLink}
            href={`/${locale}/kosik`}
            severity="secondary"
            size="md"
          >
            {d.cart}
          </LinkButton>
        </div>
      )}
    </article>
  );
};

export const CheckoutView = ({
  dictionary: d,
  locale,
  locks,
  options,
}: {
  dictionary: Dictionary;
  locale: string;
  /** The tabs' Web Locks; the browser's `navigator.locks` when absent. */
  locks?: CheckoutLockManager | undefined;
  options: CheckoutOptions;
}) => {
  const router = useRouter();
  if (options.state === "ready") {
    return <ReadyCheckout dictionary={d} locale={locale} locks={locks} options={options} />;
  }
  return (
    <article className="mx-auto flex max-w-n1-product-content flex-col items-start gap-5 p-5">
      <h1 className="text-2xl leading-normal font-bold">{d.checkout.heading}</h1>
      <output>{d.checkout.unavailable}</output>
      <Button appearance="outline" onClick={() => router.refresh()} severity="secondary" size="md">
        {d.contact.retry}
      </Button>
      <LinkButton
        appearance="solid"
        as={NextLink}
        href={`/${locale}/kosik`}
        severity="secondary"
        size="md"
      >
        {d.checkout.back}
      </LinkButton>
    </article>
  );
};
