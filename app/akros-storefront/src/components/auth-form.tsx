"use client";

import { useRef, useState } from "react";
import type { ReactNode, SubmitEvent } from "react";
import { Predicate, Result, Schema } from "effect";
import { useRouter } from "next/navigation";
import { useDictionary, useStoreHref } from "@/ontos/market-context";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { FormCheckbox } from "@techsio/ui-kit/molecules/form-checkbox";
import { FormInput } from "@/components/form-controls";
import StoreLink from "@/components/store-link";
import { VerificationResendForm } from "@/components/verification-resend-form";
import { marketRequestHeaders } from "@/ontos/market-locale";

const accountResponseSchema = Schema.Struct({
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
  form: HTMLFormElement,
  operation: "login" | "register",
  requestId?: string,
) => {
  const fields = new FormData(form);
  const response = await fetch("/api/ontos/account", {
    body: JSON.stringify({
      ...Object.fromEntries(fields),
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

export const LoginForm = () => {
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
      const result = await submitAccount(form, "login");
      if (!result.ok) {
        setVerificationRequired(result.code === "verification_required");
        setErrorMessage(result.message ?? copy.accountUnavailable);
      } else if (result.outcome === "SESSION_CREATED") {
        form.reset();
        router.push(storeHref("/dokonceni-registrace"));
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

export const RegistrationForm = () => {
  const copy = useDictionary().auth;
  const [submitted, setSubmitted] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [pending, setPending] = useState(false);
  const requestId = useRef<string | undefined>(undefined);
  const performRegistration = async (form: HTMLFormElement) => {
    requestId.current ??= crypto.randomUUID();
    setPending(true);
    setErrorMessage("");
    try {
      const result = await submitAccount(form, "register", requestId.current);
      if (!result.ok) {
        setErrorMessage(result.message ?? copy.accountUnavailable);
      } else if (result.outcome === "ENROLLMENT_STARTED") {
        form.reset();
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
    void performRegistration(form);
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
          required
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
      <FormCheckbox label={copy.consent} name="privacyConsent" required size="sm" />
      <Button disabled={pending || submitted} severity="primary" size="md" type="submit">
        {pending ? copy.creating : copy.create}
      </Button>
      {errorMessage && <p role="alert">{errorMessage}</p>}
      {submitted && <output className="sf-form-success">{copy.registrationAccepted}</output>}
    </form>
  );
};
