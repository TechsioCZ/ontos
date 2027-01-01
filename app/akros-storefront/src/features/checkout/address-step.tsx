"use client";
import StoreLink from "@/components/store-link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useDictionary, useMarket, useMarketCountries, useStoreHref } from "@/ontos/market-context";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { FormCheckbox } from "@techsio/ui-kit/molecules/form-checkbox";
import { FormInput, FormTextarea } from "@/components/form-controls";
import { useCart } from "@/features/cart/cart-provider";
import { CuttingNoteFields } from "./cutting-note-fields";
import { useCheckout } from "./checkout-provider";
import { AddressFields } from "./address-fields";
import { formatCountry } from "./checkout-format";
import { SavedCheckoutAddress } from "./saved-checkout-address";
import type { SavedAddresses } from "./saved-checkout-address";
import {
  clampCuttingNote,
  clampOrderNote,
  getDelivery,
  isPickupDelivery,
  ORDER_NOTE_MAX_LENGTH,
  orderDraft,
  orderNoteInputMaxLength,
  validateAddresses,
} from "@/features/checkout/checkout-state";
import type {
  CheckoutAddress,
  CheckoutDraft,
  CheckoutErrors,
} from "@/features/checkout/checkout-state";
import { useCartQuote } from "@/ontos/cart-revalidation";

/** A market that sells to one country leaves nothing to choose: both addresses are in it. */
const useOnlyMarketCountry = (countries: readonly string[]) => {
  const { draft, updateDraft } = useCheckout();
  const onlyCountry = countries.length === 1 ? countries[0] : undefined;
  useEffect(() => {
    if (
      onlyCountry !== undefined &&
      (draft.billing.country !== onlyCountry || draft.delivery.country !== onlyCountry)
    ) {
      updateDraft((current) => ({
        ...current,
        billing: { ...current.billing, country: onlyCountry },
        delivery: { ...current.delivery, country: onlyCountry },
      }));
    }
  }, [draft.billing.country, draft.delivery.country, onlyCountry, updateDraft]);
};

const BillingAddressCopy = ({ address }: { address: CheckoutAddress }) => {
  const locale = useMarket()?.formatLocale ?? "cs-CZ";
  return (
    <div className="sf-checkout-address-copy">
      <p>{address.street}</p>
      <p>{address.city}</p>
      <p>{address.postalCode}</p>
      {address.country !== "" && <p>{formatCountry(address.country, locale)}</p>}
    </div>
  );
};

/** The counter appears for the last 15 characters before the limit. */
const ORDER_NOTE_COUNTER_MIN_LENGTH = ORDER_NOTE_MAX_LENGTH - 15;

/** The shopper's optional note to the seller; it travels with the order as its note. */
const OrderNoteField = ({ error }: { error?: string }) => {
  const { draft, updateDraft } = useCheckout();
  const { cart } = useCart();
  const copy = useDictionary().checkout.address;
  const noteLength = orderDraft(draft, cart).note.length;
  const showCounter = noteLength >= ORDER_NOTE_COUNTER_MIN_LENGTH;
  const atLimit = noteLength >= ORDER_NOTE_MAX_LENGTH;
  const describedBy = [
    atLimit ? "checkout-note-limit" : undefined,
    showCounter ? "checkout-note-counter" : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="sf-checkout-address-section">
      <h2 className="text-(length:--sf-checkout-choice-size) leading-(--sf-checkout-heading-leading) font-bold">
        {copy.noteTitle}
      </h2>
      <div className="sf-checkout-note-field">
        <FormTextarea
          aria-describedby={describedBy || undefined}
          helpText={error}
          id="checkout-note"
          label={copy.note}
          maxLength={orderNoteInputMaxLength(cart.lines, draft.cuttingNotes)}
          onChange={(event) =>
            updateDraft((current) => ({
              ...current,
              note: clampOrderNote(event.target.value, cart.lines, current.cuttingNotes),
            }))
          }
          rows={4}
          size="sm"
          validateStatus={error === undefined ? "default" : "error"}
          value={draft.note}
        />
        {showCounter && (
          <div className="sf-checkout-note-feedback">
            {atLimit && (
              <StatusText id="checkout-note-limit" size="sm" status="error">
                {copy.noteLimitReached}
              </StatusText>
            )}
            <span className="sf-checkout-note-counter" id="checkout-note-counter">
              {noteLength}/{ORDER_NOTE_MAX_LENGTH}
            </span>
          </div>
        )}
      </div>
      <CuttingNoteFields
        helpText={copy.cuttingHelp(ORDER_NOTE_MAX_LENGTH)}
        lines={cart.lines}
        note={draft.note}
        notes={draft.cuttingNotes ?? {}}
        onChange={(key, value) =>
          updateDraft((current) => ({
            ...current,
            cuttingNotes: {
              ...current.cuttingNotes,
              [key]: clampCuttingNote(key, value, cart.lines, current.note, current.cuttingNotes),
            },
          }))
        }
      />
    </div>
  );
};

const VatIdField = ({ error: formatError }: { error: string | undefined }) => {
  const { draft, updateDraft, vatIdError } = useCheckout();
  const error = formatError ?? vatIdError;
  return (
    <FormInput
      helpText={error}
      id="checkout-vat-id"
      label={useDictionary().checkout.address.vatId}
      onChange={(event) => updateDraft((current) => ({ ...current, vatId: event.target.value }))}
      size="sm"
      validateStatus={error === undefined ? "default" : "error"}
      value={draft.vatId}
    />
  );
};

const NoCountriesNotice = () => {
  const countries = useMarketCountries();
  const copy = useDictionary().checkout.address;
  if (countries.length !== 0) {
    return null;
  }
  return (
    <StatusText role="alert" size="sm" status="error">
      {copy.noCountries}
    </StatusText>
  );
};

const DeliveryAddressSection = ({
  accountEmail,
  addressBook,
  draft,
  errors,
  pickup,
  updateDraft,
}: {
  accountEmail: string | null;
  addressBook: SavedAddresses | undefined;
  draft: CheckoutDraft;
  errors: CheckoutErrors;
  pickup: boolean;
  updateDraft: ReturnType<typeof useCheckout>["updateDraft"];
}) => {
  const copy = useDictionary().checkout.address;
  if (pickup) {
    return null;
  }
  return (
    <div className="sf-checkout-address-section">
      <h2 className="text-(length:--sf-checkout-choice-size) leading-(--sf-checkout-heading-leading) font-bold">
        {copy.deliveryAddress}
      </h2>
      <FormCheckbox
        checked={draft.differentDeliveryAddress}
        id="different-delivery-address"
        label={copy.differentDelivery}
        onCheckedChange={(differentDeliveryAddress) =>
          updateDraft((current) => ({ ...current, differentDeliveryAddress }))
        }
        size="sm"
      />
      {draft.differentDeliveryAddress && (
        <SavedCheckoutAddress
          addresses={addressBook}
          draft={draft.delivery}
          key={accountEmail}
          onChange={(delivery) => updateDraft((current) => ({ ...current, delivery }))}
          purpose="DELIVERY"
        >
          <AddressFields
            address={draft.delivery}
            errors={errors}
            onChange={(delivery) => updateDraft((current) => ({ ...current, delivery }))}
            prefix="delivery"
          />
        </SavedCheckoutAddress>
      )}
    </div>
  );
};

export const AddressStep = ({ addresses }: { addresses?: SavedAddresses }) => {
  const { accountEmail, draft, methods, updateDraft, vatIdError } = useCheckout();
  const router = useRouter();
  const storeHref = useStoreHref();
  const { checkout } = useDictionary();
  const copy = checkout.address;
  const countries = useMarketCountries();
  const pickup = isPickupDelivery(getDelivery(draft, methods)?.id);
  const { cart } = useCart();
  const combined = orderDraft(draft, cart);
  const validationDraft = pickup ? { ...combined, differentDeliveryAddress: false } : combined;
  const signedIn = (accountEmail ?? "") !== "";
  const addressBook = signedIn ? addresses : undefined;
  const formRef = useRef<HTMLFormElement>(null);
  const [editing, setEditing] = useState(
    () =>
      vatIdError !== undefined ||
      !signedIn ||
      Object.keys(
        validateAddresses(
          { ...combined, differentDeliveryAddress: false },
          countries,
          checkout.validation,
        ),
      ).length > 0,
  );
  const [attempted, setAttempted] = useState(false);
  const quote = useCartQuote();
  const blocked = quote ? !quote.canContinue : false;
  const errors = attempted
    ? validateAddresses(validationDraft, countries, checkout.validation)
    : {};
  useOnlyMarketCountry(countries);
  const focusError = () =>
    requestAnimationFrame(() =>
      formRef.current
        ?.querySelector<HTMLElement>(
          'input[aria-invalid="true"], button[aria-invalid="true"], textarea[aria-invalid="true"]',
        )
        ?.focus(),
    );
  const saveBilling = () => {
    const billingErrors = validateAddresses(
      { ...combined, differentDeliveryAddress: false },
      countries,
      checkout.validation,
    );
    if (Object.keys(billingErrors).length) {
      setAttempted(true);
      focusError();
      return;
    }
    setEditing(false);
  };
  return (
    <form
      data-sf-checkout-address
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (blocked) {
          return;
        }
        setAttempted(true);
        const invalid = validateAddresses(validationDraft, countries, checkout.validation);
        if (vatIdError !== undefined || Object.keys(invalid).length) {
          if (Object.keys(invalid).some((key) => !key.startsWith("delivery."))) {
            setEditing(true);
          }
          focusError();
          return;
        }
        router.push(storeHref("/kosik/shrnuti"));
      }}
      ref={formRef}
    >
      <section
        aria-labelledby="address-title"
        className="sf-checkout-panel sf-checkout-section-stack"
      >
        <div>
          <h1 className="sf-checkout-section-heading" id="address-title">
            {checkout.steps.address}
          </h1>
          <StatusText className="sf-checkout-address-intro" size="sm">
            {signedIn ? copy.accountIntro : copy.guestIntro}
          </StatusText>
          {editing ? (
            <div className="sf-checkout-address-fields">
              <FormInput
                autoComplete="email"
                helpText={errors.email}
                id="checkout-email"
                label={checkout.email}
                onChange={(event) =>
                  updateDraft((current) => ({ ...current, email: event.target.value }))
                }
                required
                size="sm"
                type="email"
                validateStatus={errors.email ? "error" : "default"}
                value={draft.email}
              />
              <FormInput
                autoComplete="organization"
                id="checkout-company"
                label={copy.company}
                onChange={(event) =>
                  updateDraft((current) => ({ ...current, company: event.target.value }))
                }
                size="sm"
                value={draft.company}
              />
              <FormInput
                helpText={errors.companyId}
                id="checkout-company-id"
                label={copy.companyId}
                onChange={(event) =>
                  updateDraft((current) => ({ ...current, companyId: event.target.value }))
                }
                size="sm"
                validateStatus={errors.companyId ? "error" : "default"}
                value={draft.companyId}
              />
              <VatIdField error={errors.vatId} />
            </div>
          ) : (
            <div className="sf-checkout-address-copy">
              <p>
                {draft.billing.firstName} {draft.billing.lastName}
              </p>
              <p>{draft.email}</p>
              {draft.company && <p>{draft.company}</p>}
              {draft.companyId && <p>{copy.companyIdValue(draft.companyId)}</p>}
              {draft.vatId && <p>{copy.vatIdValue(draft.vatId)}</p>}
              <p>{draft.billing.phone}</p>
            </div>
          )}
        </div>
        <div className="sf-checkout-address-section">
          <h2 className="text-(length:--sf-checkout-choice-size) leading-(--sf-checkout-heading-leading) font-bold">
            {copy.billingAddress}
          </h2>
          {editing ? (
            <SavedCheckoutAddress
              addresses={addressBook}
              draft={draft.billing}
              key={accountEmail}
              onChange={(billing) => updateDraft((current) => ({ ...current, billing }))}
              purpose="BILLING"
            >
              <AddressFields
                address={draft.billing}
                errors={errors}
                onChange={(billing) => updateDraft((current) => ({ ...current, billing }))}
                prefix="billing"
              />
            </SavedCheckoutAddress>
          ) : (
            <BillingAddressCopy address={draft.billing} />
          )}
          <Button
            appearance="outline"
            aria-label={editing ? copy.save : copy.editBilling}
            className="sf-checkout-address-action"
            data-sf-checkout-action
            onClick={() => (editing ? saveBilling() : setEditing(true))}
            severity="secondary"
            size="sm"
            type="button"
            uppercase
          >
            {editing ? copy.save : copy.edit}
          </Button>
        </div>
        <DeliveryAddressSection
          accountEmail={accountEmail}
          addressBook={addressBook}
          draft={draft}
          errors={errors}
          pickup={pickup}
          updateDraft={updateDraft}
        />
        <OrderNoteField error={errors.note} />
        <NoCountriesNotice />
      </section>
      <div className="sf-checkout-actions">
        <LinkButton
          as={StoreLink}
          className="sf-checkout-back"
          data-sf-checkout-action
          href="/kosik/doprava-platba"
          severity="secondary"
          size="sm"
          uppercase
        >
          {copy.back}
        </LinkButton>
        <div className="sf-checkout-next">
          <Button
            aria-describedby={blocked ? "address-blocked" : undefined}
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
            <StatusText id="address-blocked" size="sm">
              {quote?.blockedReason}
            </StatusText>
          )}
        </div>
      </div>
    </form>
  );
};
