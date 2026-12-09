"use client";

import { useRef, useState } from "react";
import type { SubmitEvent } from "react";
import { Predicate, Result, Schema } from "effect";
import { Button } from "@techsio/ui-kit/atoms/button";
import { FormInput } from "@/components/form-controls";
import { useDictionary } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";

const decodeResendSuccess = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Struct({ outcome: Schema.optionalKey(Schema.String) })),
);
const decodeResendFailure = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({ message: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
  ),
);

type ResendResult =
  | { kind: "refused"; message: string | null | undefined }
  | { kind: "sent" | "unconfirmed" | "unavailable" };

const requestVerification = async (form: HTMLFormElement): Promise<ResendResult> => {
  const email = new FormData(form).get("email");
  const response = await fetch("/api/ontos/account", {
    body: JSON.stringify({ email, operation: "resend-verification" }),
    headers: { "content-type": "application/json", ...marketRequestHeaders() },
    method: "POST",
  });
  const body = await response.text();
  if (response.ok) {
    const result = decodeResendSuccess(body);
    if (Result.isSuccess(result)) {
      return result.success.outcome === "EMAIL_VERIFICATION_REQUESTED"
        ? { kind: "sent" }
        : { kind: "unconfirmed" };
    }
  } else {
    const result = decodeResendFailure(body);
    if (Result.isSuccess(result)) {
      return { kind: "refused", message: result.success.message };
    }
  }
  return { kind: "unavailable" };
};

export const VerificationResendForm = () => {
  const copy = useDictionary().auth.resend;
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [sent, setSent] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  const performResend = async (form: HTMLFormElement) => {
    setPending(true);
    setSent(false);
    setErrorMessage("");
    try {
      const result = await requestVerification(form);
      if (result.kind === "sent") {
        setSent(true);
      } else if (result.kind === "refused") {
        setErrorMessage(result.message ?? copy.failed);
      } else if (result.kind === "unconfirmed") {
        setErrorMessage(copy.notConfirmed);
      } else {
        setErrorMessage(copy.unavailable);
      }
    } catch (error) {
      setErrorMessage(Predicate.isError(error) ? error.message : copy.unavailable);
    }
    inFlight.current = false;
    setPending(false);
  };
  const resend = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || inFlight.current) {
      return;
    }
    inFlight.current = true;
    void performResend(event.currentTarget);
  };

  return (
    <form action="/api/ontos/account" className="sf-auth-form" method="post" onSubmit={resend}>
      <FormInput
        autoComplete="email"
        id="verification-resend-email"
        label={copy.label}
        maxLength={320}
        name="email"
        required
        size="sm"
        type="email"
      />
      <Button disabled={pending} severity="secondary" size="md" type="submit">
        {pending ? copy.sending : copy.submit}
      </Button>
      {errorMessage && <p role="alert">{errorMessage}</p>}
      {sent && <output>{copy.sent}</output>}
    </form>
  );
};
