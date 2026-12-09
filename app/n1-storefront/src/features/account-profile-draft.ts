"use client";

import { useState } from "react";
import type { CustomerAddressIdentity } from "@/ontos/customer-addresses-client";
import type { CustomerProfile, CustomerProfilePageState } from "@/ontos/customer-profile";
import { sameCheckoutCustomer } from "./checkout-session-observation";

type Fields = Pick<CustomerProfile, "displayName" | "phone">;
interface ProfileDraft {
  readonly fields: Fields | null;
  readonly identity: CustomerAddressIdentity | null;
  readonly version: string | null;
}
const profileDraft = (
  identity: CustomerAddressIdentity | null,
  profile: CustomerProfile | null,
): ProfileDraft => ({
  fields: profile === null ? null : { displayName: profile.displayName, phone: profile.phone },
  identity,
  version: profile?.version ?? null,
});

/** Editable values outlive the private form's presentation guard, never its customer or revision. */
export const useAccountProfileDraft = (
  identity: CustomerAddressIdentity | null,
  initial: CustomerProfilePageState | { state: "loading" },
) => {
  const profile =
    identity !== null && initial.state === "ready" && initial.viewerEmail === identity.email
      ? initial.profile
      : null;
  const [draft, setDraft] = useState(() => profileDraft(identity, profile));
  const changed =
    !sameCheckoutCustomer(draft.identity, identity) ||
    (profile !== null && draft.version !== profile.version);
  const current = changed ? profileDraft(identity, profile) : draft;
  if (current !== draft) {
    setDraft(current);
  }
  const handleChange = (field: keyof Fields, value: string) => {
    setDraft((previous) =>
      sameCheckoutCustomer(previous.identity, identity) &&
      previous.version === profile?.version &&
      previous.fields !== null
        ? { ...previous, fields: { ...previous.fields, [field]: value } }
        : previous,
    );
  };
  return { fields: current.fields, handleChange };
};
