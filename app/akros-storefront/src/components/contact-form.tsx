"use client";

import { useRef, useState } from "react";
import type { SubmitEvent } from "react";
import { Option, Predicate, Result, Schema } from "effect";
import { Button } from "@techsio/ui-kit/atoms/button";
import { FormInput, FormTextarea } from "@/components/form-controls";
import { useBrand } from "@/brand/brand-context";
import type { Dictionary } from "@/i18n";
import type { InquiryKind, InquirySubmission } from "@/ontos/inquiry-model";
import { useDictionary } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";

const inquiryConfirmation = Schema.Struct({ taskId: Schema.String });
const inquiryRefusal = Schema.Struct({ message: Schema.String });
const formText = (data: FormData, name: string) =>
  Option.getOrElse(Schema.decodeUnknownOption(Schema.String)(data.get(name)), () => "");

const defaultSubject = (kind: InquiryKind, copy: Dictionary["contact"]["form"]) => {
  if (kind === "COMPLAINT") {
    return copy.complaintSubject;
  }
  return kind === "PRODUCT_QUESTION" ? copy.productSubject : copy.defaultSubject;
};

const productSubject = (name: string, copy: Dictionary["contact"]["form"]) =>
  name === "" ? "" : copy.productSubjectValue(name).slice(0, 160);

const fieldSize = (compact: boolean) => (compact ? "sm" : "md");

export const ContactForm = ({
  compact = false,
  defaultMessage,
  kind = "CONTACT",
  productId,
  productName = "",
}: {
  compact?: boolean;
  /** Prefilled message, e.g. the product and variants a product-question link selected. */
  defaultMessage?: string;
  kind?: InquiryKind;
  productId?: string;
  productName?: string;
}) => {
  const brand = useBrand();
  const copy = useDictionary().contact.form;
  const [pending, setPending] = useState(false);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const submission = useRef<{ identity: string; requestId: string } | null>(null);
  const submitting = useRef(false);
  const performSubmission = async (form: HTMLFormElement) => {
    const data = new FormData(form);
    const fields: Omit<InquirySubmission, "requestId"> = {
      email: formText(data, "email"),
      kind,
      message: formText(data, "message"),
      name: formText(data, "name"),
      subject: formText(data, "subject").trim() || defaultSubject(kind, copy),
    };
    if (productId !== undefined && productId !== "") {
      fields.productId = productId;
    }
    const identity = JSON.stringify(fields);
    if (submission.current?.identity !== identity) {
      submission.current = { identity, requestId: crypto.randomUUID() };
    }
    submitting.current = true;
    setPending(true);
    setErrorMessage("");
    try {
      const response = await fetch("/api/ontos/inquiries", {
        body: JSON.stringify({ ...fields, requestId: submission.current.requestId }),
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        method: "POST",
      });
      const body: unknown = await response.json();
      if (response.ok) {
        const confirmation = Schema.decodeUnknownResult(inquiryConfirmation)(body);
        if (Result.isSuccess(confirmation)) {
          setTaskId(confirmation.success.taskId);
        } else {
          setErrorMessage(copy.notConfirmed);
        }
      } else {
        const refusal = Schema.decodeUnknownResult(inquiryRefusal)(body);
        setErrorMessage(
          Result.isSuccess(refusal) ? refusal.success.message : copy.responseUnconfirmed,
        );
      }
    } catch (error) {
      setErrorMessage(Predicate.isError(error) ? error.message : copy.connectionFailed);
    }
    submitting.current = false;
    setPending(false);
  };
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || pending) {
      return;
    }
    void performSubmission(event.currentTarget);
  };
  if (taskId !== null) {
    return <output className="sf-form-success">{copy.success(brand.name, taskId)}</output>;
  }
  return (
    <form
      action="/api/ontos/inquiries"
      aria-busy={pending}
      className="sf-contact-form"
      method="post"
      onSubmit={submit}
    >
      <fieldset className="grid gap-4 border-0 p-0" disabled={pending}>
        <legend className="sr-only">
          {kind === "COMPLAINT" ? copy.complaintSubject : copy.contactLegend}
        </legend>
        <div className="sf-form-grid">
          <FormInput
            autoComplete="name"
            id={compact ? "faq-name" : "contact-name"}
            label={copy.name}
            maxLength={120}
            name="name"
            required
            size={fieldSize(compact)}
          />
          <FormInput
            autoComplete="email"
            id={compact ? "faq-email" : "contact-email"}
            inputMode="email"
            label={copy.email}
            maxLength={254}
            name="email"
            required
            size={fieldSize(compact)}
            type="email"
          />
        </div>
        {productName !== "" && (
          <p>
            {copy.productQuestion} <strong>{productName}</strong>
          </p>
        )}
        {!compact && (
          <FormInput
            defaultValue={productSubject(productName, copy)}
            id="contact-subject"
            label={copy.subject}
            maxLength={160}
            name="subject"
            placeholder={copy.subjectPlaceholder}
            size="md"
          />
        )}
        <FormTextarea
          defaultValue={defaultMessage?.slice(0, 1500)}
          id={compact ? "faq-message" : "contact-message"}
          label={copy.message}
          maxLength={1500}
          name="message"
          placeholder={kind === "COMPLAINT" ? copy.complaintPlaceholder : copy.messagePlaceholder}
          required
          rows={compact ? 4 : 6}
          size={fieldSize(compact)}
        />
        <p>{copy.privacyNote(brand.name)}</p>
        {kind === "COMPLAINT" && <p>{copy.complaintNote}</p>}
        <Button severity="primary" size={compact ? "md" : undefined} type="submit">
          {pending ? copy.sending : copy.submit}
        </Button>
      </fieldset>
      {errorMessage !== "" && <p role="alert">{errorMessage}</p>}
    </form>
  );
};
