import { describe, expect, it } from "@rstest/core";
import {
  b2bRegistrationActionPayload,
  inquiryActionPayload,
  parseInquirySubmission,
} from "@/ontos/inquiry-model";
import type { InquirySubmission } from "@/ontos/inquiry-model";

const inquiry = {
  email: "pavel@example.com",
  kind: "CONTACT",
  message: "Prosím o informaci.",
  name: "Pavel",
  requestId: "97672670-44ed-4de3-915d-e40e2cebe99c",
  subject: "Materiál",
} satisfies InquirySubmission;

const product = (productName: string) => ({
  productId: "sf-product",
  productName,
  productSlug: "sroub-m8",
});
describe("governed inquiry input", () => {
  it("keeps actual contact data and discards caller-owned tenant, owner and product labels", () => {
    expect(
      parseInquirySubmission({
        ...inquiry,
        legalEntityId: "foreign",
        ownerPrincipalRef: {},
        productName: "invented",
      }),
    ).toEqual(inquiry);
  });
  it("accepts bounded opaque catalog identities, not only UUIDs, for a product inquiry", () => {
    expect(parseInquirySubmission({ ...inquiry, kind: "PRODUCT_QUESTION" })).toBeNull();
    for (const productId of ["sf-product-fh-ii", inquiry.requestId]) {
      expect(
        parseInquirySubmission({ ...inquiry, kind: "PRODUCT_QUESTION", productId })?.productId,
      ).toBe(productId);
    }
    for (const productId of ["", " ", "p".repeat(301), 123]) {
      expect(
        parseInquirySubmission({ ...inquiry, kind: "PRODUCT_QUESTION", productId }),
      ).toBeNull();
    }
    expect(parseInquirySubmission({ ...inquiry, productId: inquiry.requestId })).toBeNull();
  });
  it("refuses invalid email, missing replay identity and oversized messages", () => {
    for (const patch of [
      { email: "no-address" },
      { requestId: "" },
      // The task owner accepts only a versioned RFC UUID as the request id.
      { requestId: "97672670-44ed-0de3-915d-e40e2cebe99c" },
      { requestId: "97672670-44ed-4de3-715d-e40e2cebe99c" },
      { email: `${"e".repeat(243)}@example.com` },
      { subject: "s".repeat(161) },
      { name: "n".repeat(121) },
      { message: "x".repeat(1501) },
      { name: " " },
      { kind: "NEWSLETTER" },
    ]) {
      expect(parseInquirySubmission({ ...inquiry, ...patch })).toBeNull();
    }
  });
  it("trims customer text and keeps values at the owner's limits", () => {
    const edge = {
      email: `${"e".repeat(242)}@example.com`,
      message: "m".repeat(1500),
      name: "n".repeat(120),
      subject: "s".repeat(160),
    };
    expect(
      parseInquirySubmission({
        ...inquiry,
        email: ` ${edge.email} `,
        message: ` ${edge.message} `,
        name: ` ${edge.name}\n`,
        subject: `\t${edge.subject} `,
      }),
    ).toEqual({ ...inquiry, ...edge });
  });
  it("preserves the submission and normalizes the owner product identity", () => {
    const question = {
      ...inquiry,
      kind: "PRODUCT_QUESTION",
      productId: "sf-product",
    } satisfies InquirySubmission;
    expect(inquiryActionPayload(inquiry)?.storefrontInquiry).toEqual(inquiry);
    const payload = inquiryActionPayload(question, product(" Šroub M8 "));
    expect(payload?.storefrontInquiry).toEqual({ ...question, ...product("Šroub M8") });
  });
  it("refuses instead of clipping when the task text would exceed the owner's limits", () => {
    const question = {
      ...inquiry,
      email: `${"e".repeat(88)}@example.com`,
      kind: "PRODUCT_QUESTION",
      message: "m".repeat(1500),
      name: "N".repeat(120),
      productId: "sf-product",
    } satisfies InquirySubmission;
    const sample = inquiryActionPayload(question, product("P"));
    if (sample === null) {
      throw new Error("Expected an admissible product inquiry");
    }
    const remaining = 2000 - sample.description.length + 1;
    const fitting = inquiryActionPayload(question, product("P".repeat(remaining)));
    expect(fitting?.description).toHaveLength(2000);
    expect(fitting?.storefrontInquiry.message).toBe(question.message);
    expect(inquiryActionPayload(question, product("P".repeat(remaining + 1)))).toBeNull();
    expect(
      inquiryActionPayload({ ...question, message: "?" }, product("P".repeat(301))),
    ).toBeNull();
    expect(inquiryActionPayload({ ...question, message: "?" }, product(" "))).toBeNull();
    // A product question without its owner product (or the reverse) is never sent.
    expect(inquiryActionPayload(question)).toBeNull();
    expect(inquiryActionPayload(inquiry, product("Šroub"))).toBeNull();
  });
  it("files complaints with their own inquiry kind", () => {
    const complaint = { ...inquiry, kind: "COMPLAINT" } as const;
    expect(inquiryActionPayload(complaint)?.storefrontInquiry).toEqual(complaint);
  });
});
describe("B2B registration lead", () => {
  const lead = {
    companyName: "AKROS Test s.r.o.",
    contactName: "Real Customer",
    dic: "CZ12345678",
    email: "real@example.test",
    ico: "12345678",
    phone: "+420 777 123 456",
    requestId: inquiry.requestId,
  };
  const details = [
    "Firma: AKROS Test s.r.o.",
    "IČO: 12345678",
    "DIČ: CZ12345678",
    "Kontaktní osoba: Real Customer",
    "E-mail: real@example.test",
    "Telefon: +420 777 123 456",
  ].join("\n");
  it("files all registration company and contact details as one contact inquiry", () => {
    const payload = b2bRegistrationActionPayload(lead);
    expect(payload).toEqual({
      description: [
        "B2B registrace z webu AKROS – ověřte firmu a přidělte B2B přístup.",
        "",
        details,
      ].join("\n"),
      storefrontInquiry: {
        email: "real@example.test",
        kind: "CONTACT",
        message: details,
        name: "Real Customer",
        requestId: inquiry.requestId,
        subject: "B2B registrace: AKROS Test s.r.o.",
      },
      title: "Žádost o B2B účet: AKROS Test s.r.o.",
    });
    expect(payload && parseInquirySubmission(payload.storefrontInquiry)).toEqual(
      payload?.storefrontInquiry,
    );
  });
  it("marks omitted optional VAT id and phone as not provided", () => {
    const payload = b2bRegistrationActionPayload({
      ...lead,
      dic: "",
      phone: "",
    });
    expect(payload?.storefrontInquiry.message).toContain("DIČ: neuvedeno");
    expect(payload?.storefrontInquiry.message).toContain("Telefon: neuvedeno");
  });
  it("clips company and contact text to the task owner's limits without losing the lead", () => {
    const payload = b2bRegistrationActionPayload({
      ...lead,
      companyName: "Firma ".repeat(100),
      contactName: "Kontakt ".repeat(30),
    });
    expect(payload?.title.length).toBeLessThanOrEqual(200);
    expect(payload?.storefrontInquiry.subject.length).toBeLessThanOrEqual(160);
    expect(payload?.storefrontInquiry.name.length).toBeLessThanOrEqual(120);
    expect(payload?.title).toContain("Žádost o B2B účet:");
    expect(payload?.storefrontInquiry.subject).toContain("B2B registrace:");
    expect(payload && parseInquirySubmission(payload.storefrontInquiry)).not.toBeNull();
  });
  it("refuses a lead the task owner could not accept", () => {
    expect(b2bRegistrationActionPayload({ ...lead, companyName: " " })).toBeNull();
    expect(b2bRegistrationActionPayload({ ...lead, email: "not-an-email" })).toBeNull();
    expect(
      b2bRegistrationActionPayload({ ...lead, email: `${"e".repeat(243)}@example.test` }),
    ).toBeNull();
    expect(b2bRegistrationActionPayload({ ...lead, requestId: "not-a-uuid" })).toBeNull();
  });
});
