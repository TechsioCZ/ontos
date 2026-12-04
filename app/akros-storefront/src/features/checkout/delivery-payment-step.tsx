"use client";
import Image from "next/image";
import StoreLink from "@/components/store-link";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useDictionary, useMoney, useStoreHref } from "@/ontos/market-context";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Icon } from "@techsio/ui-kit/atoms/icon";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { RadioGroup } from "@techsio/ui-kit/molecules/radio-group";
import { RadioGroupLabel } from "@/components/form-controls";
import { useCheckout } from "./checkout-provider";
import { selectDelivery, validateMethods } from "@/features/checkout/checkout-state";
import { formatCheckoutPrice } from "./checkout-format";
import { useCartQuote } from "@/ontos/cart-revalidation";

export const DeliveryPaymentStep = () => {
  const money = useMoney();
  const { checkout } = useDictionary();
  const copy = checkout.delivery;
  const { draft, methods, methodsError, updateDraft } = useCheckout();
  const router = useRouter();
  const storeHref = useStoreHref();
  const formRef = useRef<HTMLFormElement>(null);
  const [attempted, setAttempted] = useState(false);
  const errors = attempted ? validateMethods(draft, methods, checkout.validation) : {};
  const quote = useCartQuote();
  const blocked = !methods.length || (quote ? !quote.canContinue : true);
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (blocked) {
          return;
        }
        setAttempted(true);
        const invalid = validateMethods(draft, methods, checkout.validation);
        if (Object.keys(invalid).length) {
          const selector = invalid.deliveryId ? 'input[name="delivery"]' : '[role="combobox"]';
          requestAnimationFrame(() =>
            formRef.current?.querySelector<HTMLElement>(selector)?.focus(),
          );
          return;
        }
        router.push(storeHref("/kosik/dodaci-udaje"));
      }}
      ref={formRef}
    >
      <div className="sf-checkout-panel sf-checkout-section-stack" data-sf-checkout-methods>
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
            validateStatus={errors.deliveryId ? "error" : "default"}
            value={draft.deliveryId}
          >
            <RadioGroupLabel className="sr-only">{copy.methodLabel}</RadioGroupLabel>
            <RadioGroup.ItemGroup>
              {methods.map((method) => {
                const price = method.priceMinor;
                return (
                  <RadioGroup.Item data-sf-checkout-method key={method.id} value={method.id}>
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
            {errors.deliveryId && (
              <RadioGroup.StatusText status="error">{errors.deliveryId}</RadioGroup.StatusText>
            )}
          </RadioGroup>
          {!methods.length && <output>{methodsError || copy.loading}</output>}
          <StatusText className="sf-checkout-section-note" size="sm">
            {copy.carrierNote}
          </StatusText>
        </section>
        <section aria-labelledby="payment-title">
          <h2 className="sf-checkout-section-heading" id="payment-title">
            {copy.paymentTitle}
          </h2>
          <div data-sf-checkout-payment-note>
            <strong>{copy.noOnlinePayment}</strong>
            <StatusText size="sm">{copy.paymentNote}</StatusText>
          </div>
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
            aria-describedby={blocked ? "methods-blocked" : undefined}
            data-sf-checkout-action
            disabled={blocked}
            severity="primary"
            size="sm"
            type="submit"
            uppercase
          >
            {copy.next}
          </Button>
          {blocked && (
            <StatusText id="methods-blocked" size="sm">
              {quote?.blockedReason}
            </StatusText>
          )}
        </div>
      </div>
    </form>
  );
};
