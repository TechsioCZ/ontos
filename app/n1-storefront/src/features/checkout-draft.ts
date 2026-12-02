"use client";

import { createContext, useContext, useEffect, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { CustomerAddressIdentity } from "@/ontos/customer-addresses-client";
import type { CheckoutOptions } from "@/ontos/checkout-server";
import type { CheckoutPostalDraft } from "./checkout-saved-address";
import { sameCheckoutCustomer } from "./checkout-session-observation";

export type CheckoutContactField = "firstName" | "lastName" | "email" | "phone";
export interface CheckoutEditableDraft {
  readonly contact: Record<CheckoutContactField, string>;
  readonly identity: CustomerAddressIdentity | null;
  readonly postal: CheckoutPostalDraft;
  readonly touched: Partial<Record<CheckoutContactField, boolean>>;
}
export interface CheckoutDraftState {
  readonly fields: CheckoutEditableDraft | null;
  readonly identity: CustomerAddressIdentity | null;
  readonly shippingId: string | null;
}
export const CheckoutDraftStateContext = createContext<CheckoutDraftState | null>(null);
export const CheckoutDraftDispatchContext = createContext<Dispatch<
  SetStateAction<CheckoutDraftState>
> | null>(null);

export const useCheckoutDraft = () => {
  const draft = useContext(CheckoutDraftStateContext);
  const setDraft = useContext(CheckoutDraftDispatchContext);
  return draft === null || setDraft === null ? null : { draft, setDraft };
};

export const useCheckoutShippingDraft = (
  options: Extract<CheckoutOptions, { state: "ready" }>,
  confirmed: boolean,
) => {
  const context = useCheckoutDraft();
  const setDraft = context?.setDraft;
  const [localShippingId, setLocalShippingId] = useState<string | null>(null);
  const selected = context === null ? localShippingId : context.draft.shippingId;
  const shippingId = options.shippingMethods.some((item) => item.id === selected)
    ? selected
    : (options.shippingMethods[0]?.id ?? null);
  useEffect(() => {
    if (confirmed) {
      setDraft?.((previous) =>
        previous.fields === null && previous.shippingId === null
          ? previous
          : { ...previous, fields: null, shippingId: null },
      );
    }
  }, [confirmed, setDraft]);
  const setShippingId = (value: string | null) => {
    setLocalShippingId(value);
    setDraft?.((previous) => ({ ...previous, shippingId: value }));
  };
  return { setShippingId, shippingId };
};

export const saveCheckoutFields = (
  previous: CheckoutDraftState,
  fields: CheckoutEditableDraft,
): CheckoutDraftState => {
  if (!sameCheckoutCustomer(previous.identity, fields.identity)) {
    return previous;
  }
  const saved = previous.fields;
  return saved?.contact === fields.contact &&
    saved.identity === fields.identity &&
    saved.postal === fields.postal &&
    saved.touched === fields.touched
    ? previous
    : { ...previous, fields };
};
