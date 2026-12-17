"use client";

import { useRef, useState, useTransition } from "react";
import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@techsio/ui-kit/atoms/button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { useDictionary, useMarketCountries } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";
import type { CheckoutSavedAddress } from "@/ontos/address-book";
import type { CheckoutAddress } from "./checkout-state";
import { CheckoutSelect } from "./checkout-select";

export const SavedCheckoutAddress = ({
  addresses,
  children,
  draft,
  onChange,
  purpose,
}: {
  addresses?: readonly CheckoutSavedAddress[];
  children: ReactNode;
  draft: CheckoutAddress;
  onChange: (address: CheckoutAddress) => void;
  purpose: "BILLING" | "DELIVERY";
}): ReactNode => {
  const copy = useDictionary().checkout.address;
  const countries = useMarketCountries();
  const router = useRouter();
  const [, startTransition] = useTransition();
  const id = `saved-address-${purpose.toLowerCase()}`;
  const matchingPurpose = (addresses ?? []).filter((address) => address.purposes.includes(purpose));
  const selected = matchingPurpose.find(
    ({ city, country, postalCode, street }) =>
      city === draft.city &&
      country === draft.country &&
      postalCode === draft.postalCode &&
      street === draft.street,
  );
  const items = matchingPurpose.map(({ city, id: value, postalCode, street }) => ({
    label: `${street}, ${postalCode} ${city}`,
    value,
  }));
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

  if (addresses === undefined) {
    return children;
  }

  return (
    <>
      {items.length > 0 && (
        <CheckoutSelect
          id={id}
          items={items}
          label={purpose === "BILLING" ? copy.bookBillingLabel : copy.bookDeliveryLabel}
          onChange={(value) => {
            const address = matchingPurpose.find((entry) => entry.id === value);
            if (address !== undefined) {
              const { city, country, postalCode, street } = address;
              onChange({ ...draft, city, country, postalCode, street });
            }
          }}
          required={false}
          value={selected?.id ?? ""}
        />
      )}
      {children}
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
