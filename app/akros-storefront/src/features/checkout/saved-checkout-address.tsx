"use client";

import { Suspense, use, useRef, useState, useTransition } from "react";
import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@techsio/ui-kit/atoms/button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { useDictionary, useMarketCountries } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";
import type { CheckoutSavedAddress } from "@/ontos/address-book";
import type { CheckoutAddress } from "./checkout-state";
import { CheckoutSelect } from "./checkout-select";

/** The customer's saved addresses as the page streams them; null when they could not be read. */
export type SavedAddresses = Promise<readonly CheckoutSavedAddress[] | null>;

interface SavedAddressProps {
  addresses: SavedAddresses;
  draft: CheckoutAddress;
  purpose: "BILLING" | "DELIVERY";
}

const forPurpose = (
  addresses: readonly CheckoutSavedAddress[] | null,
  purpose: SavedAddressProps["purpose"],
) => (addresses ?? []).filter((address) => address.purposes.includes(purpose));

const selectedIn = (addresses: readonly CheckoutSavedAddress[], draft: CheckoutAddress) =>
  addresses.find(
    ({ city, country, postalCode, street }) =>
      city === draft.city &&
      country === draft.country &&
      postalCode === draft.postalCode &&
      street === draft.street,
  );

const SavedAddressSelect = ({
  addresses,
  draft,
  onChange,
  purpose,
}: SavedAddressProps & { onChange: (address: CheckoutAddress) => void }) => {
  const copy = useDictionary().checkout.address;
  const matchingPurpose = forPurpose(use(addresses), purpose);
  if (matchingPurpose.length === 0) {
    return null;
  }
  return (
    <CheckoutSelect
      id={`saved-address-${purpose.toLowerCase()}`}
      items={matchingPurpose.map(({ city, id: value, postalCode, street }) => ({
        label: `${street}, ${postalCode} ${city}`,
        value,
      }))}
      label={purpose === "BILLING" ? copy.bookBillingLabel : copy.bookDeliveryLabel}
      onChange={(value) => {
        const address = matchingPurpose.find((entry) => entry.id === value);
        if (address !== undefined) {
          const { city, country, postalCode, street } = address;
          onChange({ ...draft, city, country, postalCode, street });
        }
      }}
      required={false}
      value={selectedIn(matchingPurpose, draft)?.id ?? ""}
    />
  );
};

const SaveAddress = ({ addresses, draft, purpose }: SavedAddressProps) => {
  const book = use(addresses);
  const copy = useDictionary().checkout.address;
  const countries = useMarketCountries();
  const router = useRouter();
  const [, startTransition] = useTransition();
  const selected = selectedIn(forPurpose(book, purpose), draft);
  const [lastSave, setLastSave] = useState<{
    fingerprint: string;
    state: "pending" | "error" | "saved";
  }>();
  const lastAttempt = useRef<{ fingerprint: string; operationId: string }>(null);
  const postalAddress = {
    addressLine1: draft.street.trim(),
    city: draft.city.trim(),
    countryCode: draft.country,
    postalCode: draft.postalCode.trim(),
  };
  const fingerprint = JSON.stringify(postalAddress);
  const state = lastSave?.fingerprint === fingerprint ? lastSave.state : undefined;
  const save = async () => {
    if (lastSave?.state === "pending") {
      return;
    }
    const operationId =
      lastAttempt.current?.fingerprint === fingerprint
        ? lastAttempt.current.operationId
        : crypto.randomUUID();
    lastAttempt.current = { fingerprint, operationId };
    setLastSave({ fingerprint, state: "pending" });
    try {
      const response = await fetch("/api/ontos/account/addresses", {
        body: JSON.stringify({ operationId, postalAddress, purpose }),
        cache: "no-store",
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        method: "POST",
        signal: AbortSignal.timeout(12_000),
      });
      setLastSave({ fingerprint, state: response.ok ? "saved" : "error" });
      if (response.ok) {
        router.refresh();
      }
    } catch {
      setLastSave({ fingerprint, state: "error" });
    }
  };

  if (book === null) {
    return null;
  }

  return (
    <>
      <Button
        appearance="outline"
        disabled={
          lastSave?.state === "pending" ||
          state === "saved" ||
          selected !== undefined ||
          !postalAddress.addressLine1 ||
          !postalAddress.city ||
          !postalAddress.postalCode ||
          !countries.includes(postalAddress.countryCode)
        }
        onClick={() => startTransition(save)}
        severity="secondary"
        size="sm"
        type="button"
      >
        {purpose === "BILLING" ? copy.bookBillingSave : copy.bookDeliverySave}
      </Button>
      {state === "error" && (
        <StatusText role="alert" status="error">
          {copy.bookSaveFailed}
        </StatusText>
      )}
      {state === "saved" && (
        <output>
          <StatusText>{copy.bookSaved}</StatusText>
        </output>
      )}
    </>
  );
};

/** The address fields with the customer's saved addresses around them; the fields never wait for or remount with them. */
export const SavedCheckoutAddress = ({
  addresses,
  children,
  draft,
  onChange,
  purpose,
}: Omit<SavedAddressProps, "addresses"> & {
  addresses: SavedAddresses | undefined;
  children: ReactNode;
  onChange: (address: CheckoutAddress) => void;
}): ReactNode => {
  const { loading } = useDictionary().account.addresses;
  if (addresses === undefined) {
    return children;
  }
  return (
    <>
      <Suspense fallback={<output>{loading}</output>}>
        <SavedAddressSelect
          addresses={addresses}
          draft={draft}
          onChange={onChange}
          purpose={purpose}
        />
      </Suspense>
      {children}
      <Suspense fallback={null}>
        <SaveAddress addresses={addresses} draft={draft} purpose={purpose} />
      </Suspense>
    </>
  );
};
