"use client";

import { useState } from "react";
import type { SubmitEvent } from "react";
import { Predicate, Schema } from "effect";
import { useRouter } from "next/navigation";
import { useDictionary, useStoreHref } from "@/ontos/market-context";
import { Button } from "@techsio/ui-kit/atoms/button";
import { FormInput } from "@/components/form-controls";
import { AccountShell } from "@/components/account-shell";
import { CustomerAddressBook } from "./customer-address-book";
import type { CustomerAddressBookInitial } from "./customer-address-book";
import { CustomerConsents } from "./customer-consents";
import type { CustomerConsentsInitial } from "./customer-consents";
import { PasswordChange } from "./password-change";
import { requestPasswordChange } from "./password-change-request";
import type { CustomerAccount } from "@/ontos/account";
import { isCustomerProfile } from "@/ontos/profile-model";
import { publishHeaderSession } from "./header-session";
import { resetCustomerData } from "@/features/cart/reset-customer-data";
import type { CustomerProfile } from "@/ontos/profile-model";

const isMessageResponse = Schema.is(Schema.Struct({ message: Schema.String }));
const isSavedProfileResponse = Schema.is(
  Schema.Struct({ outcome: Schema.Literal("PROFILE_SAVED"), profile: Schema.Unknown }),
);

/** Login identity is read-only; editable contact data is owned by Party Registry through Commerce. */
export const AccountProfilePage = ({
  account,
  initialAddressBook,
  initialConsents,
  profile,
}: {
  account: CustomerAccount;
  initialAddressBook?: CustomerAddressBookInitial;
  initialConsents?: CustomerConsentsInitial;
  profile: CustomerProfile;
}) => {
  const router = useRouter();
  const storeHref = useStoreHref();
  const { profile: copy, shell } = useDictionary().account;
  const [pending, setPending] = useState<"save" | "logout" | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [saved, setSaved] = useState(false);
  const [values, setValues] = useState(profile);
  const [sourceVersion, setSourceVersion] = useState(profile.version);
  if (sourceVersion !== profile.version) {
    setSourceVersion(profile.version);
    setValues(profile);
  }

  const save = async () => {
    if (pending) {
      return;
    }
    setPending("save");
    setErrorMessage("");
    setSaved(false);
    try {
      const response = await fetch("/api/ontos/account/profile", {
        body: JSON.stringify(values),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      const result: unknown = await response.json();
      if (!response.ok) {
        setErrorMessage(isMessageResponse(result) ? result.message : copy.saveFailed);
      } else if (!isSavedProfileResponse(result) || !isCustomerProfile(result.profile)) {
        setErrorMessage(copy.saveNotConfirmed);
      } else {
        setValues(result.profile);
        setSaved(true);
      }
    } catch (error) {
      setErrorMessage(Predicate.isError(error) ? error.message : copy.saveFailed);
    }
    setPending(null);
    // A refused multi-command save can have completed some native commands; show the owner's real state.
    router.refresh();
  };
  const logout = async () => {
    if (pending) {
      return;
    }
    setPending("logout");
    setErrorMessage("");
    try {
      const response = await fetch("/api/ontos/account", {
        body: JSON.stringify({ operation: "logout" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      if (response.ok) {
        resetCustomerData();
        publishHeaderSession("anonymous");
        router.replace(storeHref("/prihlaseni"));
        router.refresh();
      } else {
        setErrorMessage(copy.logoutFailedRetry);
      }
    } catch (error) {
      setErrorMessage(Predicate.isError(error) ? error.message : copy.logoutFailed);
    }
    setPending(null);
  };
  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void save();
  };
  const edit = (field: "displayName" | "phone" | "contactEmail", value: string) => {
    setValues((previous) => ({ ...previous, [field]: value }));
    setSaved(false);
  };
  return (
    <AccountShell active="profile">
      <h1>{shell.profile}</h1>
      <form
        action="/api/ontos/account/profile"
        className="sf-auth-form"
        method="post"
        onSubmit={onSubmit}
      >
        <FormInput
          autoComplete="name"
          disabled={pending !== null}
          id="account-name"
          label={copy.name}
          maxLength={300}
          name="displayName"
          onChange={(event) => {
            edit("displayName", event.target.value);
          }}
          required
          size="sm"
          value={values.displayName}
        />
        <FormInput
          autoComplete="username"
          id="account-email"
          label={copy.loginEmail}
          name="email"
          readOnly
          size="sm"
          type="email"
          value={account.email}
        />
        <p>{copy.loginEmailNote}</p>
        <FormInput
          autoComplete="tel"
          disabled={pending !== null}
          id="account-phone"
          label={copy.phone}
          maxLength={100}
          name="phone"
          onChange={(event) => {
            edit("phone", event.target.value);
          }}
          size="sm"
          type="tel"
          value={values.phone}
        />
        <FormInput
          disabled={pending !== null}
          id="account-contact-email"
          label={copy.contactEmail}
          maxLength={320}
          name="contactEmail"
          onChange={(event) => {
            edit("contactEmail", event.target.value);
          }}
          size="sm"
          type="email"
          value={values.contactEmail}
        />
        <p>{copy.storedNote}</p>
        <Button disabled={pending !== null} severity="primary" size="sm" type="submit">
          {pending === "save" ? copy.saving : copy.save}
        </Button>
        <Button
          disabled={pending !== null}
          onClick={() => {
            void logout();
          }}
          severity="primary"
          size="sm"
          type="button"
        >
          {pending === "logout" ? copy.loggingOut : copy.logout}
        </Button>
        {saved && <output>{copy.saved}</output>}
        {errorMessage && <p role="alert">{errorMessage}</p>}
      </form>
      <section className="mt-(--dimension-40) max-w-(--sf-account-field-width)">
        <PasswordChange changePassword={requestPasswordChange} />
      </section>
      <CustomerAddressBook initial={initialAddressBook ?? { state: "unavailable" }} />
      <CustomerConsents initial={initialConsents ?? { state: "unavailable" }} />
    </AccountShell>
  );
};
