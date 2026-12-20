import { describe, expect, it } from "@rstest/core";
import {
  inquiryActionPayload,
  inquiryTaskTitle,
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
  it("builds exactly the submit-storefront-inquiry payload", () => {
    const question = {
      ...inquiry,
      kind: "PRODUCT_QUESTION",
      productId: "sf-product",
    } satisfies InquirySubmission;
    expect(inquiryActionPayload(inquiry)).toEqual({
      description: "Kontakt: Pavel <pavel@example.com>\n\nProsím o informaci.",
      storefrontInquiry: inquiry,
      title: "Kontaktní dotaz: Materiál",
    });
    expect(
      inquiryActionPayload(question, {
        productId: "sf-product",
        productName: " Šroub M8 ",
        productSlug: "sroub-m8",
      }),
    ).toEqual({
      description: "Kontakt: Pavel <pavel@example.com>\nProdukt: Šroub M8\n\nProsím o informaci.",
      storefrontInquiry: { ...question, productName: "Šroub M8", productSlug: "sroub-m8" },
      title: "Dotaz na produkt: Materiál",
    });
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
    const prefix = `Kontakt: ${question.name} <${question.email}>\nProdukt: \n\n`.length;
    const fitting = inquiryActionPayload(question, product("P".repeat(2000 - 1500 - prefix)));
    expect(fitting?.description).toHaveLength(2000);
    expect(fitting?.storefrontInquiry.message).toBe(question.message);
    expect(inquiryActionPayload(question, product("P".repeat(2001 - 1500 - prefix)))).toBeNull();
    expect(
      inquiryActionPayload({ ...question, message: "?" }, product("P".repeat(301))),
    ).toBeNull();
    expect(inquiryActionPayload({ ...question, message: "?" }, product(" "))).toBeNull();
    // A product question without its owner product (or the reverse) is never sent.
    expect(inquiryActionPayload(question)).toBeNull();
    expect(inquiryActionPayload(inquiry, product("Šroub"))).toBeNull();
  });
  it("names complaint intake honestly instead of claiming a formal case", () => {
    expect(inquiryTaskTitle({ ...inquiry, kind: "COMPLAINT" })).toBe(
      "Podnět k reklamaci: Materiál",
    );
  });
});
