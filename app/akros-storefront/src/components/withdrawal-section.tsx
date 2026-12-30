"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SubmitEvent } from "react";
import { Option, Schema } from "effect";
import { Button } from "@techsio/ui-kit/atoms/button";
import { FormInput } from "@/components/form-controls";
import {
  StorefrontWithdrawalResultSchema,
  withdrawalDeclarationPreview,
} from "@app/merchandise-storefront-contracts/withdrawal";
import type { StorefrontWithdrawalResult } from "@app/merchandise-storefront-contracts/withdrawal";
import { useDictionary } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";

const profileSchema = Schema.Struct({
  profile: Schema.Struct({
    contactEmail: Schema.String,
    displayName: Schema.String,
  }),
});
const refusalSchema = Schema.Struct({ message: Schema.String });

type ModalOutcome = { readonly kind: "expired" } | { readonly kind: "success" };

export const WithdrawalSection = () => {
  const copy = useDictionary().contact.withdrawal;
  const formCopy = useDictionary().contact.form;
  const [open, setOpen] = useState(false);
  const [customerName, setCustomerName] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [orderNumber, setOrderNumber] = useState("");
  const [pending, setPending] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [outcome, setOutcome] = useState<ModalOutcome | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const profileRequested = useRef(false);
  const submitting = useRef(false);
  const generation = useRef(0);
  const submission = useRef<{ identity: string; requestId: string } | null>(null);

  const prefill = async () => {
    if (profileRequested.current) {
      return;
    }
    profileRequested.current = true;
    try {
      const response = await fetch("/api/ontos/account/profile", {
        cache: "no-store",
        headers: marketRequestHeaders(),
      });
      if (!response.ok) {
        return;
      }
      const profile = Option.getOrUndefined(
        Schema.decodeUnknownOption(profileSchema)(await response.json()),
      )?.profile;
      if (profile === undefined) {
        return;
      }
      setCustomerName((current) => (current.trim() === "" ? profile.displayName : current));
      setCustomerEmail((current) => (current.trim() === "" ? profile.contactEmail : current));
    } catch {
      // A failed prefill never blocks the guest form.
    }
  };

  const openModal = () => {
    setOpen(true);
    void prefill();
  };

  const closeModal = useCallback(() => {
    generation.current += 1;
    setOpen(false);
    setErrorMessage("");
    setOutcome(null);
    setPending(false);
    submitting.current = false;
    triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    const focusTimer = window.setTimeout(() => {
      if (open) {
        nameRef.current?.focus();
      }
    }, 0);
    const onKeyDown = (event: KeyboardEvent) => {
      if (open && event.key === "Escape") {
        event.preventDefault();
        closeModal();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [closeModal, open]);

  const send = async () => {
    if (submitting.current || pending) {
      return;
    }
    const name = customerName.trim();
    const email = customerEmail.trim();
    const number = orderNumber.trim();
    if (name === "" || number === "" || !/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u.test(email)) {
      setErrorMessage(copy.invalid);
      return;
    }
    const identity = JSON.stringify({
      customerEmail: email,
      customerName: name,
      orderNumber: number,
    });
    if (submission.current?.identity !== identity) {
      submission.current = { identity, requestId: crypto.randomUUID() };
    }
    const { requestId } = submission.current;
    const activeGeneration = generation.current;
    submitting.current = true;
    setPending(true);
    setErrorMessage("");
    try {
      const response = await fetch("/api/ontos/withdrawals", {
        body: JSON.stringify({
          customerEmail: email,
          customerName: name,
          orderNumber: number,
          requestId,
        }),
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        method: "POST",
      });
      const body: unknown = await response.json();
      if (generation.current !== activeGeneration) {
        return;
      }
      if (response.ok) {
        const result = Schema.decodeUnknownOption(StorefrontWithdrawalResultSchema)(body);
        if (Option.isSome(result) && result.value.outcome !== "NOT_VERIFIED") {
          const accepted: StorefrontWithdrawalResult = result.value;
          setOutcome(
            accepted.deadlineState === "EXPIRED" ? { kind: "expired" } : { kind: "success" },
          );
        } else {
          setErrorMessage(copy.unconfirmed);
        }
      } else {
        const refusal = Schema.decodeUnknownOption(refusalSchema)(body);
        setErrorMessage(Option.isSome(refusal) ? refusal.value.message : copy.unconfirmed);
      }
    } catch (error) {
      submitting.current = false;
      setPending(false);
      if (generation.current !== activeGeneration) {
        return;
      }
      const failure = Schema.is(Schema.instanceOf(Error))(error) ? error.message : "";
      setErrorMessage(failure === "" ? formCopy.connectionFailed : failure);
      return;
    }
    if (generation.current === activeGeneration) {
      submitting.current = false;
      setPending(false);
    }
  };

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void send();
  };

  const modalTitleId = "withdrawal-modal-title";
  const declaration = withdrawalDeclarationPreview({
    customerEmail: customerEmail.trim() || "—",
    customerName: customerName.trim() || "—",
    orderNumber: orderNumber.trim() || "—",
  });

  return (
    <section className="sf-withdrawal-entry" id="odstoupeni-od-smlouvy">
      <Button onClick={openModal} ref={triggerRef} severity="primary" size="md" type="button">
        {copy.button}
      </Button>
      {open && (
        <dialog
          aria-labelledby={modalTitleId}
          aria-modal="true"
          className="sf-withdrawal-backdrop"
          onCancel={(event) => {
            event.preventDefault();
            closeModal();
          }}
          open
        >
          <div className="sf-withdrawal-dialog">
            <header className="sf-withdrawal-header">
              <h2 id={modalTitleId}>{copy.title}</h2>
              <button
                aria-label={copy.close}
                className="sf-withdrawal-close"
                onClick={closeModal}
                type="button"
              >
                ×
              </button>
            </header>
            {outcome === null ? (
              <form className="sf-withdrawal-form" onSubmit={submit}>
                <p>{copy.info}</p>
                <FormInput
                  autoComplete="name"
                  id="withdrawal-name"
                  label={copy.nameLabel}
                  maxLength={200}
                  name="customerName"
                  onChange={(event) => setCustomerName(event.currentTarget.value)}
                  ref={nameRef}
                  required
                  size="md"
                  value={customerName}
                />
                <div className="sf-form-grid">
                  <FormInput
                    id="withdrawal-order"
                    label={copy.orderLabel}
                    maxLength={40}
                    name="orderNumber"
                    onChange={(event) => setOrderNumber(event.currentTarget.value)}
                    required
                    size="md"
                    value={orderNumber}
                  />
                  <FormInput
                    autoComplete="email"
                    id="withdrawal-email"
                    inputMode="email"
                    label={copy.emailLabel}
                    maxLength={254}
                    name="customerEmail"
                    onChange={(event) => setCustomerEmail(event.currentTarget.value)}
                    required
                    size="md"
                    type="email"
                    value={customerEmail}
                  />
                </div>
                <div className="sf-withdrawal-declaration-block">
                  <p className="sf-withdrawal-declaration-title">{copy.declarationTitle}</p>
                  <pre className="sf-withdrawal-declaration">{declaration}</pre>
                </div>
                {errorMessage !== "" && <p role="alert">{errorMessage}</p>}
                <div className="sf-withdrawal-actions">
                  <Button onClick={closeModal} severity="secondary" size="sm" type="button">
                    {copy.cancel}
                  </Button>
                  <Button disabled={pending} severity="primary" size="sm" type="submit">
                    {pending ? copy.sending : copy.submit}
                  </Button>
                </div>
              </form>
            ) : (
              <div className="sf-withdrawal-outcome">
                {outcome.kind === "expired" ? (
                  <p role="alert">{copy.expiredWarning}</p>
                ) : (
                  <output>{copy.success}</output>
                )}
                <div className="sf-withdrawal-actions">
                  <Button onClick={closeModal} severity="secondary" size="sm" type="button">
                    {copy.close}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </dialog>
      )}
    </section>
  );
};
