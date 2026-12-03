"use client";

import { useState } from "react";
import type { ReactNode } from "react";
import { usePortalAuth } from "./auth-view";
import { CheckoutDraftDispatchContext, CheckoutDraftStateContext } from "./checkout-draft";
import type { CheckoutDraftState } from "./checkout-draft";
import { sameCheckoutCustomer } from "./checkout-session-observation";
import { CheckoutQuoteCacheContext, createCheckoutQuoteCache } from "./use-cart-quote";

/** Document-local edits survive route navigation, scoped by the market layout and opaque customer. */
export const CheckoutDraftProvider = ({ children }: { children: ReactNode }) => {
  const auth = usePortalAuth({ mode: "login" });
  const identity = auth.loaded && auth.outcome.state === "admitted" ? auth.outcome : null;
  const [draft, setDraft] = useState<CheckoutDraftState>({
    fields: null,
    identity,
    shippingId: null,
  });
  const [retainedQuotes, setRetainedQuotes] = useState(createCheckoutQuoteCache);
  const current = sameCheckoutCustomer(draft.identity, identity)
    ? draft
    : { fields: null, identity, shippingId: null };
  const quotes = current === draft ? retainedQuotes : createCheckoutQuoteCache();
  if (current !== draft) {
    setDraft(current);
    setRetainedQuotes(quotes);
  }
  return (
    <CheckoutDraftStateContext value={current}>
      <CheckoutDraftDispatchContext value={setDraft}>
        <CheckoutQuoteCacheContext value={quotes}>{children}</CheckoutQuoteCacheContext>
      </CheckoutDraftDispatchContext>
    </CheckoutDraftStateContext>
  );
};
