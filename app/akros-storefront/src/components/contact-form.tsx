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

const complaintMessage = (data: FormData, labels: Dictionary["contact"]["form"]["complaint"]) =>
  (["type", "company", "phone", "order", "code", "quantity", "reason", "consent"] as const)
    .flatMap((key) => {
      const value = formText(data, key).trim();
      if (!value) {
        return [];
      }
      return [key === "consent" ? labels.consent : `${labels[key]}: ${value}`];
    })
    .join("\n");

const defaultSubject = (kind: InquiryKind, copy: Dictionary["contact"]["form"]) => {
  if (kind === "COMPLAINT") {
    return copy.complaintSubject;
  }
  return kind === "PRODUCT_QUESTION" ? copy.productSubject : copy.defaultSubject;
};

const productSubject = (name: string, copy: Dictionary["contact"]["form"]) =>
  name === "" ? "" : copy.productSubjectValue(name).slice(0, 160);

const submitLabel = (pending: boolean, kind: InquiryKind, copy: Dictionary["contact"]["form"]) => {
  if (pending) {
    return copy.sending;
  }
  return kind === "COMPLAINT" ? copy.complaint.submit : copy.submit;
};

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
  const complaint = kind === "COMPLAINT" ? copy.complaint : undefined;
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
      message: complaint ? complaintMessage(data, complaint) : formText(data, "message"),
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
        {complaint && (
          <>
            <h2>{complaint.customer}</h2>
            <div className="sf-form-grid">
              <label className="grid gap-1">
                {complaint.type}
                <select className="rounded border p-2" name="type">
                  <option>{complaint.customerStock}</option>
                  <option>{complaint.received}</option>
                </select>
              </label>
              <FormInput
                autoComplete="organization"
                id="claim-company"
                label={complaint.company}
                maxLength={100}
                name="company"
              />
            </div>
          </>
        )}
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
          {complaint && (
            <FormInput
              autoComplete="tel"
              id="claim-phone"
              label={complaint.phone}
              maxLength={32}
              name="phone"
              required
              type="tel"
            />
          )}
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
        {complaint ? (
          <>
            <h2>{complaint.goods}</h2>
            <div className="sf-form-grid">
              <FormInput
                id="claim-order"
                label={complaint.order}
                maxLength={64}
                name="order"
                required
              />
              <FormInput
                id="claim-code"
                label={complaint.code}
                maxLength={100}
                name="code"
                required
              />
              <FormInput
                defaultValue="1"
                id="claim-quantity"
                label={complaint.quantity}
                min={0}
                name="quantity"
                required
                step="any"
                type="number"
              />
            </div>
            <FormTextarea
              id="claim-reason"
              label={complaint.reason}
              maxLength={950}
              name="reason"
              required
              rows={5}
            />
            <label>
              <input name="consent" required type="checkbox" /> {complaint.consent}{" "}
              <a
                href="https://www.akros.cz/souhlas-o-zpracovani-osobnich-udaju-pro-reklamaci"
                rel="noopener noreferrer"
                target="_blank"
              >
                &gt;&gt;
              </a>
            </label>
            <p>{copy.complaintNote}</p>
          </>
        ) : (
          <>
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
              placeholder={copy.messagePlaceholder}
              required
              rows={compact ? 4 : 6}
              size={fieldSize(compact)}
            />
            <p>{copy.privacyNote(brand.name)}</p>
          </>
        )}
        <Button severity="primary" size={compact ? "md" : undefined} type="submit">
          {submitLabel(pending, kind, copy)}
        </Button>
      </fieldset>
      {errorMessage !== "" && <p role="alert">{errorMessage}</p>}
    </form>
  );
};
