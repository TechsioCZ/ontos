"use client";

import { useRef, useState } from "react";
import type { ReactNode, SubmitEvent } from "react";
import { Predicate, Result, Schema } from "effect";
import { useRouter } from "next/navigation";
import { useDictionary, useMarket, useStoreHref } from "@/ontos/market-context";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { FormCheckbox } from "@techsio/ui-kit/molecules/form-checkbox";
import { FormInput } from "@/components/form-controls";
import StoreLink from "@/components/store-link";
import { VerificationResendForm } from "@/components/verification-resend-form";
import { marketRequestHeaders } from "@/ontos/market-locale";
import {
  browserIsGuest,
  publishHeaderSession,
  refreshHeaderSession,
} from "@/features/account/header-session";
import { prepareAccountCarts } from "@/features/cart/account-carts";
import { resetCustomerData } from "@/features/cart/reset-customer-data";

const accountResponseSchema = Schema.Struct({
  b2bRequest: Schema.optionalKey(Schema.Literals(["ALREADY_PENDING", "PENDING"])),
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.NullOr(Schema.String)),
  outcome: Schema.optionalKey(Schema.String),
});

// Keep LinkButton's event handlers inside a client boundary for the auth server pages.
export const AuthPageLink = ({ children, href }: { children: ReactNode; href: string }) => (
  <LinkButton
    appearance="ghost"
    as={StoreLink}
    className="inline"
    data-sf-auth-link
    href={href}
    severity="secondary"
    size="current"
  >
    {children}
  </LinkButton>
);

const decodeAccountResponse = Schema.decodeUnknownResult(accountResponseSchema);
const noReply = (): typeof accountResponseSchema.Type => ({});

const submitAccount = async (
  fields: FormData,
  operation: "login" | "register",
  requestId?: string,
) => {
  const response = await fetch("/api/ontos/account", {
    body: JSON.stringify({
      ...Object.fromEntries(fields),
      b2b: fields.has("b2b"),
      operation,
      rememberMe: fields.has("rememberMe"),
      requestId,
      termsAccepted: fields.has("privacyConsent"),
    }),
    headers: { "content-type": "application/json", ...marketRequestHeaders() },
    method: "POST",
  });
  // A refusal carries the message the form shows, so both outcomes read the body.
  if (!response.ok) {
    return {
      ...Result.getOrElse(decodeAccountResponse(await response.json()), noReply),
      ok: false,
    };
  }
  return { ...Result.getOrElse(decodeAccountResponse(await response.json()), noReply), ok: true };
};

export const LoginForm = ({
  onSignedIn,
  returnTo = "/muj-ucet",
}: {
  onSignedIn?: () => void;
  /** Where a signed-in visitor continues: an address checked by `returnAddress`. */
  returnTo?: string;
}) => {
  const router = useRouter();
  const storeHref = useStoreHref();
  const copy = useDictionary().auth;
  const [errorMessage, setErrorMessage] = useState("");
  const [verificationRequired, setVerificationRequired] = useState(false);
  const [pending, setPending] = useState(false);
  const performLogin = async (form: HTMLFormElement) => {
    setPending(true);
    setErrorMessage("");
    setVerificationRequired(false);
    try {
      // Read before the sign-in replaces the session it describes.
      const wasGuest = browserIsGuest();
      const result = await submitAccount(new FormData(form), "login");
      if (!result.ok) {
        setVerificationRequired(result.code === "verification_required");
        setErrorMessage(result.message ?? copy.accountUnavailable);
      } else if (result.outcome === "SESSION_CREATED") {
        // A guest signing in keeps their cart and checkout ("Košík i rozpracované údaje zůstanou zachované"); the cart
        // check prices them for the account. Signing in over another signed-in person, or from a state the header
        // could not read, starts empty: never another account's lines, prices or address on a shared device.
        if (!wasGuest) {
          resetCustomerData();
          publishHeaderSession(null);
        }
        form.reset();
        if (onSignedIn) {
          const admission = refreshHeaderSession();
          if (wasGuest) {
            prepareAccountCarts(admission);
          }
          onSignedIn();
        } else {
          // The new session's cart read also tells the header who signed in. The account page admits the
          // session itself and sends an unfinished registration on, so opening it waits for neither.
          refreshHeaderSession(true);
          router.push(storeHref(returnTo));
        }
        // What this tab already rendered is the guest's shop; a company's buyer now gets the company's.
        router.refresh();
      } else {
        setErrorMessage(copy.loginNotConfirmed);
      }
    } catch (error) {
      setErrorMessage(Predicate.isError(error) ? error.message : copy.loginFailed);
    }
    setPending(false);
  };
  const login = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) {
      return;
    }
    void performLogin(event.currentTarget);
  };

  return (
    <>
      <form action="/api/ontos/account" className="sf-auth-form" method="post" onSubmit={login}>
        <FormInput
          autoComplete="username"
          id="login-email"
          label={copy.loginEmail}
          name="email"
          required
          size="sm"
          type="email"
        />
        <FormInput
          autoComplete="current-password"
          id="login-password"
          label={copy.password}
          name="password"
          required
          size="sm"
          type="password"
        />
        <div className="sf-auth-form__row">
          <FormCheckbox label={copy.rememberMe} name="rememberMe" size="sm" />
        </div>
        <Button block disabled={pending} severity="primary" size="md" type="submit">
          {pending ? copy.loggingIn : copy.logIn}
        </Button>
        {errorMessage && <p role="alert">{errorMessage}</p>}
      </form>
      {verificationRequired && <VerificationResendForm />}
    </>
  );
};

const nonBlankPattern = String.raw`.*\S.*`;

export const RegistrationForm = () => {
  const copy = useDictionary().auth;
  const [b2b, setB2b] = useState(false);
  const phoneRequired = useMarket()?.brand === "akros" || b2b;
  const [b2bRequest, setB2bRequest] = useState<typeof accountResponseSchema.Type.b2bRequest>();
  const [submitted, setSubmitted] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [pending, setPending] = useState(false);
  const submission = useRef<{ contact: string; requestId: string } | null>(null);
  const performRegistration = async (form: HTMLFormElement, fields: FormData) => {
    // Keep retries of the same enrollment intent together without retaining credentials.
    const contactField = (name: string) => {
      const value = fields.get(name);
      return Predicate.isString(value) ? value.trim() : "";
    };
    const wantsB2b = fields.has("b2b");
    const contact = JSON.stringify([
      `${contactField("firstName")} ${contactField("lastName")}`.trim(),
      contactField("email").toLowerCase(),
      contactField("phone"),
      wantsB2b,
      wantsB2b ? contactField("companyName") : "",
      wantsB2b ? contactField("ico") : "",
      wantsB2b ? contactField("dic").toUpperCase() : "",
    ]);
    if (submission.current?.contact !== contact) {
      submission.current = { contact, requestId: crypto.randomUUID() };
    }
    setPending(true);
    setErrorMessage("");
    setB2bRequest(undefined);
    try {
      const result = await submitAccount(fields, "register", submission.current.requestId);
      setB2bRequest(result.b2bRequest);
      if (!result.ok) {
        setErrorMessage(result.message ?? copy.accountUnavailable);
      } else if (result.outcome === "ENROLLMENT_STARTED") {
        form.reset();
        setB2b(false);
        setSubmitted(true);
      } else {
        setErrorMessage(copy.registrationNotAccepted);
      }
    } catch (error) {
      setErrorMessage(Predicate.isError(error) ? error.message : copy.registrationFailed);
    }
    setPending(false);
  };
  const register = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || submitted) {
      return;
    }
    const form = event.currentTarget;
    const fields = new FormData(form);
    if (fields.get("password") !== fields.get("passwordConfirmation")) {
      setErrorMessage(copy.passwordMismatch);
      return;
    }
    if (fields.has("b2b")) {
      const text = (name: string) => {
        const value = fields.get(name);
        return Predicate.isString(value) ? value.trim() : "";
      };
      if (text("companyName") === "") {
        setErrorMessage(copy.companyRequired);
        return;
      }
      const ico = text("ico");
      if (ico === "") {
        setErrorMessage(copy.icoRequired);
        return;
      }
      if (!/^\d{8}$/u.test(ico)) {
        setErrorMessage(copy.icoInvalid);
        return;
      }
      const dic = text("dic").toUpperCase();
      if (dic !== "" && !/^CZ\d{8,10}$/u.test(dic)) {
        setErrorMessage(copy.dicInvalid);
        return;
      }
    }
    void performRegistration(form, fields);
  };

  return (
    <form action="/api/ontos/account" className="sf-auth-form" method="post" onSubmit={register}>
      <div className="sf-form-grid">
        <FormInput
          autoComplete="given-name"
          id="register-first-name"
          label={copy.firstName}
          name="firstName"
          required
          size="sm"
          type="text"
        />
        <FormInput
          autoComplete="family-name"
          id="register-last-name"
          label={copy.lastName}
          name="lastName"
          required
          size="sm"
          type="text"
        />
        <FormInput
          autoComplete="username"
          id="register-email"
          label={copy.email}
          name="email"
          required
          size="sm"
          type="email"
        />
        <FormInput
          autoComplete="tel"
          id="register-phone"
          label={copy.phone}
          name="phone"
          pattern={phoneRequired ? nonBlankPattern : undefined}
          required={phoneRequired}
          size="sm"
          type="tel"
        />
        <FormInput
          autoComplete="new-password"
          id="register-password"
          label={copy.passwordWithHint}
          minLength={12}
          name="password"
          {...{ passwordrules: "minlength: 12;" }}
          required
          size="sm"
          type="password"
        />
        <FormInput
          autoComplete="new-password"
          id="register-password-confirm"
          label={copy.passwordConfirmation}
          minLength={12}
          name="passwordConfirmation"
          {...{ passwordrules: "minlength: 12;" }}
          required
          size="sm"
          type="password"
        />
      </div>
      <div className="sf-auth-form__row">
        <FormCheckbox
          checked={b2b}
          id="register-b2b"
          label={copy.b2bLabel}
          name="b2b"
          onCheckedChange={setB2b}
          size="sm"
        />
      </div>
      {b2b && (
        <div className="sf-form-grid" data-registration-company>
          <FormInput
            autoComplete="organization"
            id="register-company-name"
            label={copy.companyName}
            maxLength={300}
            name="companyName"
            required
            size="sm"
            type="text"
          />
          <FormInput
            autoComplete="off"
            id="register-company-ico"
            inputMode="numeric"
            label={copy.ico}
            maxLength={8}
            name="ico"
            required
            size="sm"
            type="text"
          />
          <FormInput
            autoComplete="off"
            id="register-company-dic"
            label={copy.dic}
            maxLength={12}
            name="dic"
            size="sm"
            type="text"
          />
        </div>
      )}
      <FormCheckbox label={copy.consent} name="privacyConsent" required size="sm" />
      <Button disabled={pending || submitted} severity="primary" size="md" type="submit">
        {pending ? copy.creating : copy.create}
      </Button>
      {errorMessage && <p role="alert">{errorMessage}</p>}
      {(submitted || b2bRequest !== undefined) && (
        <output className="sf-form-success">
          {submitted && <span>{copy.registrationAccepted}</span>}
          {submitted && b2bRequest !== undefined && <br />}
          {b2bRequest === "PENDING" && (
            <span>
              {copy.b2bRequestAccepted} {copy.b2bRequestPending}
            </span>
          )}
          {b2bRequest === "ALREADY_PENDING" && <span>{copy.b2bRequestPending}</span>}
        </output>
      )}
    </form>
  );
};
