"use client";

import { Button } from "@techsio/ui-kit/atoms/button";
import { Link as KitLink } from "@techsio/ui-kit/atoms/link";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { Link } from "@/features/plain-link";
import { FormInput, FormTextarea } from "./form-controls";
import { useToast } from "@techsio/ui-kit/molecules/toast";
import { Effect, Fiber } from "effect";
import { useParams } from "next/navigation";
import type { SubmitEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { inquiryMessageMaximum } from "@/ontos/inquiry";
import type { InquiryOutcome, InquiryProductContext } from "@/ontos/inquiry";
import { inquiryRuntime, startInquirySubmission } from "@/ontos/inquiry-client";
import type { Dictionary } from "@/i18n";
import { inquiryGuardKey, readInquiryBarrier, submitGuardedInquiry } from "./inquiry-guard";
import { contactActionFeedback } from "./action-feedback";
import type { ContactFeedbackState } from "./action-feedback";

const nonBlankPattern = String.raw`.*\S.*`;
const emailPattern = String.raw`[^\s@]+@[^\s@]+\.[^\s@]+`;

type ContactState = ContactFeedbackState;
type ContactField = "email" | "message" | "name";
type BarrierState = "loading" | "clear" | "blocked" | "unavailable";
const observeBarrier = (accept: (value: BarrierState) => void) =>
  readInquiryBarrier().pipe(
    Effect.match({
      onFailure: (failure) => accept(failure.reason === "blocked" ? "blocked" : "unavailable"),
      onSuccess: (blocked) => accept(blocked ? "blocked" : "clear"),
    }),
  );
const useInquiryBarrier = () => {
  const [barrier, setBarrier] = useState<BarrierState>("loading");
  useEffect(() => {
    const refresh = () => {
      inquiryRuntime.runFork(observeBarrier(setBarrier));
    };
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === inquiryGuardKey) {
        refresh();
      }
    };
    refresh();
    window.addEventListener("storage", changed);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("storage", changed);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  return {
    barrier,
    refresh: () => {
      inquiryRuntime.runFork(observeBarrier(setBarrier));
    },
  };
};
const visibleContactState = (state: ContactState, barrier: BarrierState): ContactState => {
  if (state === "pending" || state === "sent" || state === "unconfirmed") {
    return state;
  }
  if (barrier === "blocked") {
    return "unconfirmed";
  }
  return barrier === "unavailable" ? "unavailable" : state;
};

const contactFieldFeedback = (message: string, invalid = false) =>
  invalid
    ? { helpText: message, validateStatus: "error" as const }
    : { validateStatus: "default" as const };

/** N1 contact composition with owner-confirmed submission and explicit uncertain outcomes. */
export const ContactView = ({
  dictionary: d,
  question,
}: {
  dictionary: Dictionary;
  question?: { product: InquiryProductContext; state: "ready" } | { state: "unavailable" };
}) => {
  const { locale } = useParams<{ locale: string }>();
  const toaster = useToast();
  const product = question?.state === "ready" ? question.product : undefined;
  const unavailableProduct = question?.state === "unavailable";
  const defaultMessage =
    product === undefined
      ? undefined
      : [
          d.contact.productLine.replace("{name}", () => product.productName),
          ...(product.variant === undefined
            ? []
            : [
                d.contact.variantLine
                  .replace("{name}", () => product.variant?.name ?? "")
                  .replace("{sku}", () => product.variant?.sku ?? ""),
              ]),
          "",
          d.contact.productQuestionPrompt,
          "",
        ].join("\n");
  const [localState, setLocalState] = useState<ContactState>("idle");
  const [invalidFields, setInvalidFields] = useState<Partial<Record<ContactField, boolean>>>({});
  const { barrier, refresh } = useInquiryBarrier();
  const state = visibleContactState(localState, barrier);
  const active = useRef<Fiber.Fiber<InquiryOutcome> | null>(null);
  useEffect(
    () => () => {
      const fiber = active.current;
      active.current = null;
      if (fiber !== null) {
        inquiryRuntime.runFork(Fiber.interrupt(fiber));
      }
    },
    [],
  );
  const locked =
    unavailableProduct ||
    barrier === "loading" ||
    state === "pending" ||
    state === "sent" ||
    state === "unconfirmed";
  const statusText = unavailableProduct
    ? d.contact.formUnavailable
    : contactActionFeedback(state, d.contact).statusText;
  const buttonText = { pending: d.contact.submitting, unavailable: d.contact.retry };
  const editField = (field: ContactField) => {
    setInvalidFields((previous) => ({ ...previous, [field]: false }));
    setLocalState((previous) => (previous === "invalid" ? "idle" : previous));
  };
  const invalidField = (field: ContactField) =>
    setInvalidFields((previous) => ({ ...previous, [field]: true }));
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (active.current !== null || locked || !event.currentTarget.checkValidity()) {
      return;
    }
    const fields = new FormData(event.currentTarget);
    setLocalState("pending");
    const selector =
      product === undefined
        ? undefined
        : {
            productId: product.productId,
            variantIds: product.variant === undefined ? [] : [product.variant.id],
          };
    startInquirySubmission(
      active,
      (result) => {
        setLocalState(result.state);
        refresh();
        const { successToast } = contactActionFeedback(result.state, d.contact);
        if (successToast !== null) {
          toaster.create(successToast);
        }
      },
      submitGuardedInquiry(fields, locale, selector),
    );
  };
  return (
    <article className="mx-auto w-full max-w-n1-content p-10">
      <h1 className="relative text-xl leading-8 font-bold">
        {d.contacts}
        <span aria-hidden="true" className="absolute bottom-0 left-0 h-1 w-24 bg-primary" />
      </h1>
      <section aria-labelledby="returns-heading" className="mt-6 text-center">
        <p className="wrap-break-word">
          {d.contact.email}:{" "}
          <KitLink href="mailto:eshop@ndistribution.cz" size="current">
            eshop@ndistribution.cz
          </KitLink>
        </p>
        <h2 className="mt-n1-contact-address text-md" id="returns-heading">
          {d.contact.returnsHeading}
        </h2>
        <address className="mt-6 not-italic">
          <div className="space-y-2">
            <p className="text-lg font-bold">{d.contactHeading}</p>
            <p>{d.contact.administrativeCentre}</p>
            <p>{d.contact.returnsStreet}</p>
            <p>{d.contact.city}</p>
            <p>{d.contact.country}</p>
          </div>
          <p className="mt-4">
            <span className="font-medium">{d.contact.phone}: </span>
            <Link href="tel:+420244402795">+420 244 402 795</Link>
          </p>
          <div className="mt-4 space-y-2 wrap-break-word">
            <p>
              <span className="font-medium">{d.contact.shop}: </span>
              <Link href="mailto:eshop@ndistribution.cz">eshop@ndistribution.cz</Link>
            </p>
            <p>
              <span className="font-medium">{d.contact.claims}: </span>
              <Link href="mailto:reklamace@ndistribution.cz">reklamace@ndistribution.cz</Link>
            </p>
            <p>
              <span className="font-medium">{d.contact.office}: </span>
              <Link href="mailto:office@ndistribution.cz">office@ndistribution.cz</Link>
            </p>
          </div>
          <div className="mt-8 space-y-2">
            <p className="font-medium">{d.contact.premises}:</p>
            <p>{d.contact.premisesStreet}</p>
            <p>{d.contact.city}</p>
          </div>
        </address>
      </section>
      <section aria-labelledby="contact-form-heading" className="mt-6">
        <h2 className="text-lg font-semibold" id="contact-form-heading">
          {d.contact.formHeading}
        </h2>
        <form
          onInvalidCapture={(event) => {
            event.preventDefault();
            event.currentTarget
              .querySelector<HTMLInputElement | HTMLTextAreaElement>(
                "input:invalid, textarea:invalid",
              )
              ?.focus();
          }}
          onSubmit={submit}
        >
          <fieldset
            aria-busy={state === "pending"}
            aria-describedby={statusText === "" ? undefined : "contact-form-status"}
            className="n1-contact-form mt-6 grid min-w-0 gap-4 md:grid-cols-2"
            disabled={locked}
          >
            <legend className="sr-only">{d.contact.formHeading}</legend>
            <div className="min-w-0 space-y-4">
              <FormInput
                autoComplete="name"
                disabled={locked}
                {...contactFieldFeedback(d.contact.nameInvalid, invalidFields.name)}
                id="contact-name"
                label={d.contact.fullName}
                maxLength={120}
                name="name"
                onChange={() => editField("name")}
                onInvalid={() => invalidField("name")}
                pattern={nonBlankPattern}
                required
                size="md"
              />
              <FormInput
                autoComplete="tel"
                disabled={locked}
                id="contact-phone"
                label={d.contact.phone}
                maxLength={40}
                name="phone"
                onChange={() =>
                  setLocalState((previous) => (previous === "invalid" ? "idle" : previous))
                }
                size="md"
                type="tel"
              />
              <FormInput
                autoComplete="email"
                disabled={locked}
                {...contactFieldFeedback(d.auth.errors.email, invalidFields.email)}
                id="contact-email"
                label={d.contact.email}
                maxLength={254}
                name="email"
                onChange={() => editField("email")}
                onInvalid={() => invalidField("email")}
                pattern={emailPattern}
                required
                size="md"
                type="email"
              />
            </div>
            <div className="min-w-0 space-y-3">
              <FormTextarea
                defaultValue={defaultMessage}
                disabled={locked}
                {...contactFieldFeedback(d.contact.messageInvalid, invalidFields.message)}
                id="contact-message"
                label={d.contact.message}
                maxLength={inquiryMessageMaximum(product, locale)}
                name="message"
                onChange={(event) => {
                  event.currentTarget.setCustomValidity(
                    event.currentTarget.value.trim().length === 0 ? d.contact.messageInvalid : "",
                  );
                  editField("message");
                }}
                onInvalid={() => invalidField("message")}
                required
                resize="none"
                rows={5}
                size="md"
              />
              <Button
                appearance="solid"
                block
                disabled={locked}
                isLoading={state === "pending"}
                loadingText={d.contact.submitting}
                severity="secondary"
                size="md"
                type="submit"
              >
                {state === "pending" || state === "unavailable"
                  ? buttonText[state]
                  : d.contact.send}
              </Button>
              <div className="empty:hidden" id="contact-form-status">
                {statusText !== "" && (
                  <StatusText status={state === "unconfirmed" ? "warning" : "error"}>
                    {statusText}
                  </StatusText>
                )}
              </div>
            </div>
          </fieldset>
        </form>
      </section>
    </article>
  );
};
