"use client";

import { useState } from "react";
import type { ReactNode } from "react";
import { usePortalAuth } from "./auth-view";
import { CheckoutDraftDispatchContext, CheckoutDraftStateContext } from "./checkout-draft";
import type { CheckoutDraftState } from "./checkout-draft";
import { sameCheckoutCustomer } from "./checkout-session-observation";

/** Document-local edits survive route navigation, scoped by the market layout and opaque customer. */
export const CheckoutDraftProvider = ({ children }: { children: ReactNode }) => {
  const auth = usePortalAuth({ mode: "login" });
  const identity = auth.loaded && auth.outcome.state === "admitted" ? auth.outcome : null;
  const [draft, setDraft] = useState<CheckoutDraftState>({
    fields: null,
    identity,
    shippingId: null,
  });
  const current = sameCheckoutCustomer(draft.identity, identity)
    ? draft
    : { fields: null, identity, shippingId: null };
  if (current !== draft) {
    setDraft(current);
  }
  return (
    <CheckoutDraftStateContext value={current}>
      <CheckoutDraftDispatchContext value={setDraft}>{children}</CheckoutDraftDispatchContext>
    </CheckoutDraftStateContext>
  );
};
