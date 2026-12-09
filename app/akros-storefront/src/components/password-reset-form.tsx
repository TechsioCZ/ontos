"use client";

import { useState } from "react";
import type { SubmitEvent } from "react";
import { Predicate, Result, Schema } from "effect";
import { Button } from "@techsio/ui-kit/atoms/button";
import { FormInput } from "@/components/form-controls";
import { AuthPageLink } from "@/components/auth-form";
import { useDictionary } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";

const accountErrorSchema = Schema.Struct({
  message: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const accountOutcomeSchema = Schema.Struct({
  outcome: Schema.optionalKey(Schema.String),
});

type PasswordSubmission =
  | { email: string; operation: "request-password-reset" }
  | { newPassword: string; operation: "reset-password"; passwordConfirmation: string };

const fieldValue = (fields: FormData, name: string) => {
  const decoded = Schema.decodeUnknownResult(Schema.String)(fields.get(name));
  return Result.isSuccess(decoded) ? decoded.success : "";
};

const decodeAccountError = Schema.decodeUnknownResult(accountErrorSchema);
const decodeAccountOutcome = Schema.decodeUnknownResult(accountOutcomeSchema);
const accountReply = (
  error: ReturnType<typeof decodeAccountError>,
  outcome: ReturnType<typeof decodeAccountOutcome>,
) => ({
  message: Result.isSuccess(error) ? error.success.message : undefined,
  outcome: Result.isSuccess(outcome) ? outcome.success.outcome : undefined,
});

const postAccount = async (body: PasswordSubmission) => {
  const response = await fetch("/api/ontos/account", {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...marketRequestHeaders() },
    method: "POST",
  });
  // A refusal carries the message the form shows, so both outcomes read the body.
  if (!response.ok) {
    const refusal: unknown = await response.json();
    return {
      ...accountReply(decodeAccountError(refusal), decodeAccountOutcome(refusal)),
      ok: false,
    };
  }
  const reply: unknown = await response.json();
  return { ...accountReply(decodeAccountError(reply), decodeAccountOutcome(reply)), ok: true };
};

export const PasswordRequestForm = () => {
  const copy = useDictionary().auth;
  const [sent, setSent] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [pending, setPending] = useState(false);
  const performRequest = async (form: HTMLFormElement) => {
    const email = fieldValue(new FormData(form), "email");
    setPending(true);
    setErrorMessage("");
    try {
      const result = await postAccount({ email, operation: "request-password-reset" });
      if (!result.ok) {
        setErrorMessage(result.message ?? copy.accountUnavailable);
      } else if (result.outcome === "ACCOUNT_RECOVERY_STARTED") {
        setSent(true);
      } else {
        setErrorMessage(copy.passwordResetFailed);
      }
    } catch (error) {
      setErrorMessage(Predicate.isError(error) ? error.message : copy.passwordResetFailed);
    }
    setPending(false);
  };
  const request = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || sent) {
      return;
    }
    void performRequest(event.currentTarget);
  };

  return (
    <form action="/api/ontos/account" className="sf-auth-form" method="post" onSubmit={request}>
      <FormInput
        autoComplete="username"
        id="reset-request-email"
        label={copy.loginEmail}
        name="email"
        required
        size="sm"
        type="email"
      />
      <Button block disabled={pending || sent} severity="primary" size="md" type="submit">
        {pending ? copy.sendingResetLink : copy.sendResetLink}
      </Button>
      {errorMessage && <p role="alert">{errorMessage}</p>}
      {sent && <output className="sf-form-success">{copy.passwordRequestSent}</output>}
    </form>
  );
};

export const PasswordResetForm = () => {
  const copy = useDictionary().auth;
  const [done, setDone] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [pending, setPending] = useState(false);
  const performReset = async (form: HTMLFormElement) => {
    const fields = new FormData(form);
    const newPassword = fieldValue(fields, "newPassword");
    const passwordConfirmation = fieldValue(fields, "passwordConfirmation");
    if (newPassword !== passwordConfirmation) {
      setErrorMessage(copy.passwordMismatch);
      return;
    }
    setPending(true);
    setErrorMessage("");
    try {
      const result = await postAccount({
        newPassword,
        operation: "reset-password",
        passwordConfirmation,
      });
      if (!result.ok) {
        setErrorMessage(result.message ?? copy.passwordResetFailed);
      } else if (result.outcome === "PASSWORD_RESET_COMPLETED") {
        form.reset();
        setDone(true);
      } else {
        setErrorMessage(copy.passwordResetFailed);
      }
    } catch (error) {
      setErrorMessage(Predicate.isError(error) ? error.message : copy.passwordResetFailed);
    }
    setPending(false);
  };
  const reset = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || done) {
      return;
    }
    void performReset(event.currentTarget);
  };

  return (
    <form action="/api/ontos/account" className="sf-auth-form" method="post" onSubmit={reset}>
      <FormInput
        autoComplete="new-password"
        id="reset-new-password"
        label={copy.passwordWithHint}
        minLength={12}
        name="newPassword"
        {...{ passwordrules: "minlength: 12;" }}
        required
        size="sm"
        type="password"
      />
      <FormInput
        autoComplete="new-password"
        id="reset-password-confirm"
        label={copy.passwordConfirmation}
        minLength={12}
        name="passwordConfirmation"
        {...{ passwordrules: "minlength: 12;" }}
        required
        size="sm"
        type="password"
      />
      <Button block disabled={pending || done} severity="primary" size="md" type="submit">
        {pending ? copy.savingPassword : copy.savePassword}
      </Button>
      {errorMessage && <p role="alert">{errorMessage}</p>}
      {done && <output className="sf-form-success">{copy.passwordResetDone}</output>}
      {done && (
        <p>
          <AuthPageLink href="/prihlaseni">{copy.logIn}</AuthPageLink>
        </p>
      )}
    </form>
  );
};
