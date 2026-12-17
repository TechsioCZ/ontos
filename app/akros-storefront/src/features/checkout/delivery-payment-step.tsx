"use client";
import Image from "next/image";
import StoreLink from "@/components/store-link";
import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useDictionary, useMoney, useStoreHref } from "@/ontos/market-context";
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
  selectDelivery,
  selectPayment,
} from "@/features/checkout/checkout-state";
import { formatCheckoutPrice } from "./checkout-format";
import { useCartQuote } from "@/ontos/cart-revalidation";

/** What a method list shows instead of its options: one honest state each, never loading for a failure. */
const MethodsPlaceholder = ({
  count,
  empty,
  loaded,
  loading,
  status,
}: {
  count: number;
  empty: ReactNode;
  loaded: boolean;
  loading: ReactNode;
  status: ReturnType<typeof useCheckout>["methodsStatus"];
}) => {
  if (count > 0) {
    return null;
  }
  if (!loaded) {
    return status === "loading" ? (
      <output aria-busy="true" data-sf-checkout-methods-state="loading">
        {loading}
      </output>
    ) : null;
  }
  return <output data-sf-checkout-methods-state="empty">{empty}</output>;
};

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
        {methodsStatus === "failed" && (
          <div className="grid gap-3" data-sf-checkout-methods-state="failed" role="alert">
            <p>{methodsError}</p>
            <Button
              className="w-fit"
              onClick={retryMethods}
              severity="secondary"
              size="sm"
              type="button"
            >
              {copy.retry}
            </Button>
          </div>
        )}
        <section aria-labelledby="delivery-title">
          <h1 className="sf-checkout-section-heading" id="delivery-title">
            {copy.title}
          </h1>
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
                      <RadioGroup.ItemText>{method.title}</RadioGroup.ItemText>
                    </RadioGroup.ItemContent>
                    <span data-free={price === 0 || undefined} data-sf-checkout-method-price>
                      {price === 0 ? copy.free : formatCheckoutPrice(price, money)}
                    </span>
                  </RadioGroup.Item>
                );
              })}
            </RadioGroup.ItemGroup>
          </RadioGroup>
          <MethodsPlaceholder
            count={methods.length}
            empty={copy.empty}
            loaded={methodsLoaded}
            loading={copy.loading}
            status={methodsStatus}
          />
          <StatusText className="sf-checkout-section-note" size="sm">
            {copy.carrierNote}
          </StatusText>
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
            value={draft.paymentMethodId}
          >
            <RadioGroupLabel className="sr-only">{copy.paymentMethodLabel}</RadioGroupLabel>
            <RadioGroup.ItemGroup>
              {paymentMethods.map((method) => (
                <RadioGroup.Item
                  data-sf-checkout-method="payment"
                  key={method.id}
                  value={method.id}
                >
                  <RadioGroup.ItemHiddenInput />
                  <RadioGroup.ItemControl />
                  <RadioGroup.ItemContent data-sf-checkout-method-name>
                    <RadioGroup.ItemText>{method.title}</RadioGroup.ItemText>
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
          <MethodsPlaceholder
            count={paymentMethods.length}
            empty={copy.paymentEmpty}
            loaded={methodsLoaded}
            loading={copy.paymentLoading}
            status={methodsStatus}
          />
          <StatusText className="sf-checkout-section-note" size="sm">
            {copy.paymentNote}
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
            aria-describedby={blocked && blockedReason !== "" ? "methods-blocked" : undefined}
            data-sf-checkout-action
            disabled={blocked}
            severity="primary"
            size="sm"
            type="submit"
            uppercase
          >
            {copy.next}
          </Button>
          {blocked && blockedReason !== "" && (
            <StatusText id="methods-blocked" size="sm">
              {blockedReason}
            </StatusText>
          )}
        </div>
      </div>
    </form>
  );
};
