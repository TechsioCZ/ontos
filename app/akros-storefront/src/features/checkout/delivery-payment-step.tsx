"use client";
import Image from "next/image";
import StoreLink from "@/components/store-link";
import { useRouter } from "next/navigation";
import { useBrand } from "@/brand/brand-context";
import { useDictionary, useMoney, useStoreHref } from "@/ontos/market-context";
import { methodName } from "./method-name";
import { PickupLocations } from "./address-fields";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Icon } from "@techsio/ui-kit/atoms/icon";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { RadioGroup } from "@techsio/ui-kit/molecules/radio-group";
import { RadioGroupLabel } from "@/components/form-controls";
import { useCheckout } from "./checkout-provider";
import {
  getDelivery,
  getPayment,
  isPickupDelivery,
  selectDelivery,
  selectPayment,
  shownPaymentsOf,
} from "@/features/checkout/checkout-state";
import { formatCheckoutPrice } from "./checkout-format";
import { useCartQuote } from "@/ontos/cart-revalidation";

/** What a method list says instead of its options: loading, empty, or nothing (a failure has its own notice). */
const placeholderOf = (
  count: number,
  loaded: boolean,
  status: ReturnType<typeof useCheckout>["methodsStatus"],
  copy: { empty: string; loading: string },
) => {
  if (count > 0) {
    return "";
  }
  if (loaded) {
    return copy.empty;
  }
  return status === "loading" ? copy.loading : "";
};

/** The payment note, naming the test card gateway only while it is offered. */
const paymentNoteOf = (
  copy: { cardNote: string; paymentNote: string },
  paymentMethods: readonly { id: string }[],
) =>
  paymentMethods.some((method) => method.id === "ONLINE_GATEWAY")
    ? `${copy.paymentNote} ${copy.cardNote}`
    : copy.paymentNote;

const PickupLocationsNote = ({ deliveryId }: { deliveryId: string | undefined }) => {
  const brand = useBrand();
  const copy = useDictionary().checkout.delivery;
  if (!isPickupDelivery(deliveryId) || brand.pickupLocations.length === 0) {
    return null;
  }
  return (
    <div className="grid gap-3">
      <StatusText className="sf-checkout-section-note" size="sm">
        {copy.pickupLocations}
      </StatusText>
      <PickupLocations locations={brand.pickupLocations} />
    </div>
  );
};

/** A polite live region that stays mounted, so screen readers announce its text as it changes. */
const LiveText = ({ id, text }: { id: string; text: string }) => (
  <p aria-live="polite" data-sf-checkout-methods-state={text === "" ? undefined : id} id={id}>
    {text}
  </p>
);

export const DeliveryPaymentStep = () => {
  const money = useMoney();
  const { checkout } = useDictionary();
  const copy = checkout.delivery;
  const {
    draft,
    methods,
    methodsError,
    methodsLoaded,
    methodsStatus,
    paymentMethods,
    retryMethods,
    updateDraft,
  } = useCheckout();
  const router = useRouter();
  const storeHref = useStoreHref();
  const quote = useCartQuote();
  const delivery = getDelivery(draft, methods);
  const payment = getPayment(draft, paymentMethods);
  // Once a delivery is chosen only the payments that go with it are offered (cash at the store with pickup only).
  const { payments: shownPayments, selectedId: shownPaymentId } = shownPaymentsOf(
    draft,
    methods,
    paymentMethods,
  );
  // Continue exactly when the shown lists hold the chosen delivery and payment and OntOS confirmed the cart.
  let blockedReason = "";
  if (methodsLoaded && delivery === undefined && methods.length > 0) {
    blockedReason = checkout.validation.deliveryRequired;
  } else if (methodsLoaded && payment === undefined && paymentMethods.length > 0) {
    blockedReason = checkout.validation.paymentRequired;
  } else if (quote?.canContinue !== true) {
    blockedReason = quote?.blockedReason ?? "";
  }
  const blocked = delivery === undefined || payment === undefined || quote?.canContinue !== true;
  const failure = methodsStatus === "failed" ? methodsError : "";
  const deliveryState = placeholderOf(methods.length, methodsLoaded, methodsStatus, copy);
  const paymentState = placeholderOf(shownPayments.length, methodsLoaded, methodsStatus, {
    empty: copy.paymentEmpty,
    loading: copy.paymentLoading,
  });
  // The disabled continue action names every visible reason it waits for.
  const describedBy = [
    [failure, "methods-failed"],
    [deliveryState, "delivery-methods-state"],
    [paymentState, "payment-methods-state"],
    [blockedReason, "methods-blocked"],
  ]
    .filter(([text]) => text !== "")
    .map(([, id]) => id)
    .join(" ");
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked) {
          router.push(storeHref("/kosik/dodaci-udaje"));
        }
      }}
    >
      <div className="sf-checkout-panel sf-checkout-section-stack" data-sf-checkout-methods>
        <section aria-labelledby="delivery-title">
          <h1 className="sf-checkout-section-heading" id="delivery-title">
            {copy.title}
          </h1>
          <div aria-live="polite" className="grid gap-3" id="methods-failed">
            {failure !== "" && (
              <>
                <p>{failure}</p>
                <Button
                  className="mb-(--dimension-24) w-fit"
                  onClick={retryMethods}
                  severity="secondary"
                  size="sm"
                  type="button"
                >
                  {copy.retry}
                </Button>
              </>
            )}
          </div>
          <RadioGroup
            id="checkout-delivery"
            name="delivery"
            onValueChange={(id) => {
              if (id !== null && id !== "") {
                updateDraft((current) => selectDelivery(current, id));
              }
            }}
            required
            size="sm"
            value={draft.deliveryId}
          >
            <RadioGroupLabel className="sr-only">{copy.methodLabel}</RadioGroupLabel>
            <RadioGroup.ItemGroup>
              {methods.map((method) => {
                const price = method.priceMinor;
                return (
                  <RadioGroup.Item
                    data-sf-checkout-method="delivery"
                    key={method.id}
                    value={method.id}
                  >
                    <RadioGroup.ItemHiddenInput />
                    <RadioGroup.ItemControl />
                    <span aria-hidden="true" data-sf-checkout-method-mark>
                      {method.id === "PPL" ? (
                        <Image alt="" height={43} src="/akros/footer/ppl.png" width={80} />
                      ) : (
                        <Icon icon="token-icon-sf-checkout-shipping" size="lg" />
                      )}
                    </span>
                    <RadioGroup.ItemContent data-sf-checkout-method-name>
                      <RadioGroup.ItemText>
                        {methodName(checkout.methods, "shipping", method.id, method.title)}
                      </RadioGroup.ItemText>
                    </RadioGroup.ItemContent>
                    <span data-free={price === 0 || undefined} data-sf-checkout-method-price>
                      {price === 0 ? copy.free : formatCheckoutPrice(price, money)}
                    </span>
                  </RadioGroup.Item>
                );
              })}
            </RadioGroup.ItemGroup>
          </RadioGroup>
          <LiveText id="delivery-methods-state" text={deliveryState} />
          <StatusText className="sf-checkout-section-note" size="sm">
            {copy.carrierNote}
          </StatusText>
          <PickupLocationsNote deliveryId={delivery?.id} />
        </section>
        <section aria-labelledby="payment-title">
          <h2 className="sf-checkout-section-heading" id="payment-title">
            {copy.paymentTitle}
          </h2>
          <RadioGroup
            id="checkout-payment"
            name="payment"
            onValueChange={(id) => {
              if (id !== null && id !== "") {
                updateDraft((current) => selectPayment(current, id));
              }
            }}
            required
            size="sm"
            value={shownPaymentId}
          >
            <RadioGroupLabel className="sr-only">{copy.paymentMethodLabel}</RadioGroupLabel>
            <RadioGroup.ItemGroup>
              {shownPayments.map((method) => (
                <RadioGroup.Item
                  data-sf-checkout-method="payment"
                  key={method.id}
                  value={method.id}
                >
                  <RadioGroup.ItemHiddenInput />
                  <RadioGroup.ItemControl />
                  <RadioGroup.ItemContent data-sf-checkout-method-name>
                    <RadioGroup.ItemText>
                      {methodName(checkout.methods, "payment", method.id, method.title)}
                    </RadioGroup.ItemText>
                  </RadioGroup.ItemContent>
                  {method.priceMinor > 0 && (
                    <span data-sf-checkout-method-price>
                      {formatCheckoutPrice(method.priceMinor, money)}
                    </span>
                  )}
                </RadioGroup.Item>
              ))}
            </RadioGroup.ItemGroup>
          </RadioGroup>
          <LiveText id="payment-methods-state" text={paymentState} />
          <StatusText className="sf-checkout-section-note" size="sm">
            {paymentNoteOf(copy, shownPayments)}
          </StatusText>
        </section>
      </div>
      <div className="sf-checkout-actions">
        <LinkButton
          as={StoreLink}
          className="sf-checkout-back"
          data-sf-checkout-action
          href="/kosik"
          severity="secondary"
          size="sm"
          uppercase
        >
          {copy.back}
        </LinkButton>
        <div className="sf-checkout-next">
          <Button
            aria-describedby={blocked && describedBy !== "" ? describedBy : undefined}
            data-sf-checkout-action
            disabled={blocked}
            severity="primary"
            size="sm"
            type="submit"
            uppercase
          >
            {copy.next}
          </Button>
          <StatusText aria-live="polite" id="methods-blocked" size="sm">
            {blocked ? blockedReason : ""}
          </StatusText>
        </div>
      </div>
    </form>
  );
};
