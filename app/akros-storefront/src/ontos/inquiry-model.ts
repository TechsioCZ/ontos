import { Option, Schema } from "effect";
import { flow } from "effect/Function";

export type InquiryKind = "CONTACT" | "PRODUCT_QUESTION" | "COMPLAINT";
export interface InquirySubmission {
  email: string;
  kind: InquiryKind;
  message: string;
  name: string;
  productId?: string;
  requestId: string;
  subject: string;
}
/** Identity of the product the owner resolved for a product question. Never taken from the browser. */
export interface InquiryProduct {
  productId: string;
  productName: string;
  productSlug: string;
}
/** Payload of the Work Tasks action `work.tasks.submit-storefront-inquiry`. The owner refuses any other field. */
export interface InquiryActionPayload {
  description: string;
  storefrontInquiry: InquirySubmission & Partial<InquiryProduct>;
  title: string;
}
// A versioned RFC UUID, as the task owner requires for the request id that deduplicates a submission.
const uuid = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;
const inquiryText = (max: number) =>
  Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(max));
const inquirySubmissionSchema = Schema.Struct({
  email: inquiryText(254).check(Schema.isPattern(/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u)),
  kind: Schema.Literals(["CONTACT", "PRODUCT_QUESTION", "COMPLAINT"]),
  message: inquiryText(1500),
  name: inquiryText(120),
  productId: Schema.optional(
    Schema.String.check(
      Schema.isMaxLength(300),
      Schema.makeFilter((id) => id.trim().length > 0),
    ),
  ),
  requestId: Schema.String.check(Schema.isPattern(uuid)),
  subject: inquiryText(160),
}).check(
  Schema.makeFilter(
    (item) => (item.kind === "PRODUCT_QUESTION") === (item.productId !== undefined),
  ),
);

// Preserve the customer field insertion order in serialized action payloads, without forwarding extra fields.
const inquiryCustomerFields = (
  inquiry: Omit<InquirySubmission, "productId">,
): InquirySubmission => {
  const fields = { requestId: inquiry.requestId };
  return Object.assign(
    fields,
    { kind: inquiry.kind, name: inquiry.name },
    { email: inquiry.email, subject: inquiry.subject },
    { message: inquiry.message },
  );
};

/** Only customer-authored fields cross this boundary. Tenant, task owner and product labels are server-owned. */
export const parseInquirySubmission = flow(
  Schema.decodeUnknownOption(inquirySubmissionSchema),
  Option.map((item): InquirySubmission => {
    const inquiry = inquiryCustomerFields(item);
    if (item.productId !== undefined) {
      inquiry.productId = item.productId;
    }
    return inquiry;
  }),
  Option.getOrNull,
);

export const inquiryTaskTitle = (inquiry: InquirySubmission): string => {
  if (inquiry.kind === "COMPLAINT") {
    return `Podnět k reklamaci: ${inquiry.subject}`;
  }
  if (inquiry.kind === "PRODUCT_QUESTION") {
    return `Dotaz na produkt: ${inquiry.subject}`;
  }
  return `Kontaktní dotaz: ${inquiry.subject}`;
};

const within = (value: string, min: number, max: number) =>
  value.length >= min && value.length <= max;

export interface B2bRegistrationLead {
  companyName: string;
  contactName: string;
  dic?: string;
  email: string;
  ico: string;
  phone?: string;
  requestId: string;
}

const clipped = (value: string, max: number) => {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1).trimEnd()}…`;
};

/**
 * Work Tasks lead filed by a B2B registration: the storefront's registration data as one staff task. Values that
 * exceed the task owner's text limits are clipped for the task; the registration keeps the full values.
 */
export const b2bRegistrationActionPayload = (
  lead: B2bRegistrationLead,
): InquiryActionPayload | null => {
  const company = lead.companyName.trim();
  const contact = lead.contactName.trim();
  const email = lead.email.trim();
  const ico = lead.ico.trim();
  const name = clipped(contact, 120);
  if (
    company === "" ||
    contact === "" ||
    name === "" ||
    ico === "" ||
    !uuid.test(lead.requestId) ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u.test(email)
  ) {
    return null;
  }
  const dic = lead.dic?.trim() ?? "";
  const phone = lead.phone?.trim() ?? "";
  const details = [
    `Firma: ${company}`,
    `IČO: ${ico}`,
    `DIČ: ${dic === "" ? "neuvedeno" : dic}`,
    `Kontaktní osoba: ${contact}`,
    `E-mail: ${email}`,
    `Telefon: ${phone === "" ? "neuvedeno" : phone}`,
  ].join("\n");
  const title = clipped(`Žádost o B2B účet: ${company}`, 200);
  const subject = clipped(`B2B registrace: ${company}`, 160);
  const description = [
    "B2B registrace z webu AKROS – ověřte firmu a přidělte B2B přístup.",
    "",
    details,
  ].join("\n");
  if (
    !within(title, 1, 200) ||
    !within(subject, 1, 160) ||
    !within(name, 1, 120) ||
    !within(details, 1, 1500) ||
    !within(description, 1, 2000)
  ) {
    return null;
  }
  return {
    description,
    storefrontInquiry: {
      email,
      kind: "CONTACT",
      message: details,
      name,
      requestId: lead.requestId,
      subject,
    },
    title,
  };
};

/**
 * The complete action payload, or null when a text would exceed the owner's limit (title 200, description 2000,
 * product labels 300). Nothing is clipped: the customer is asked to shorten the input instead.
 */
export const inquiryActionPayload = (
  inquiry: InquirySubmission,
  owned?: InquiryProduct,
): InquiryActionPayload | null => {
  if ((inquiry.productId === undefined) !== (owned === undefined)) {
    return null;
  }
  const product =
    owned === undefined
      ? undefined
      : {
          productId: owned.productId,
          productName: owned.productName.trim(),
          productSlug: owned.productSlug.trim(),
        };
  const title = inquiryTaskTitle(inquiry);
  const description = [
    `Kontakt: ${inquiry.name} <${inquiry.email}>`,
    ...(product === undefined ? [] : [`Produkt: ${product.productName}`]),
    "",
    inquiry.message,
  ].join("\n");
  if (
    !within(title, 1, 200) ||
    !within(description, 1, 2000) ||
    (product !== undefined &&
      !(
        within(product.productId, 1, 300) &&
        within(product.productName, 1, 300) &&
        within(product.productSlug, 1, 300)
      ))
  ) {
    return null;
  }
  const payload = { title };
  return Object.assign(payload, {
    description,
    storefrontInquiry: {
      ...inquiryCustomerFields(inquiry),
      ...product,
    },
  });
};
