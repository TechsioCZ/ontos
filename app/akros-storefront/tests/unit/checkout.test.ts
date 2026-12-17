import { describe, expect, it } from "vitest";
import type { CartState } from "@/features/cart/cart-state";
import {
  createCheckoutDraft,
  getCheckoutTotals,
  getReachableStep,
  parseCheckoutDraft,
  selectDelivery,
  validateAddresses,
  validateMethods,
} from "@/features/checkout/checkout-state";

const cart: CartState = {
  lines: [
    {
      imageAlt: "Řetěz",
      imageSrc: "/chain.jpg",
      minimumQuantity: 0.5,
      name: "Řetěz",
      priceExcludingVatMinor: 100,
      priceMinor: 121,
      productId: "chain",
      quantity: 0.5,
      sku: "A4",
      slug: "chain",
      stockCount: 10,
      unit: "m",
      vatRate: 21,
    },
  ],
  version: 3,
};

const methods = [{ id: "PPL", priceMinor: 12_900, title: "Doprava z owneru" }];
const paymentMethods = [{ id: "CASH_ON_DELIVERY", priceMinor: 0, title: "Platba v hotovosti" }];
const feePaymentMethods = [
  { id: "ONLINE_GATEWAY", priceMinor: 250, title: "Platba kartou (demo)" },
];
const validDraft = () => ({
  ...createCheckoutDraft(),
  billing: {
    city: "Brno",
    country: "CZ",
    firstName: "Test",
    lastName: "Customer",
    phone: "+420777123456",
    postalCode: "60200",
    street: "Test 1",
  },
  deliveryId: "PPL",
  email: "customer@example.test",
});
describe("checkout state with owner-supplied methods", () => {
  it("starts empty rather than inventing customer data", () => {
    const draft = createCheckoutDraft();
    expect(draft.email).toBe("");
    expect(draft.billing.firstName).toBe("");
    expect(draft.billing.street).toBe("");
    expect(validateAddresses(draft)).toHaveProperty("billing.street");
    expect(getCheckoutTotals(cart, draft, methods)).toMatchObject({
      net: null,
      shipping: null,
      subtotal: 61,
      vat: null,
    });
  });
  it("accepts only methods actually returned by OntOS", () => {
    expect(validateMethods(validDraft(), [], paymentMethods)).toHaveProperty("deliveryId");
    expect(validateMethods(validDraft(), methods, [])).toHaveProperty("paymentMethodId");
    expect(validateMethods(validDraft(), methods, paymentMethods)).toEqual({});
    expect(
      validateMethods({ ...validDraft(), deliveryId: "zasilkovna" }, methods, paymentMethods),
    ).toHaveProperty("deliveryId");
    expect(selectDelivery(validDraft(), "CESKA_POSTA").deliveryId).toBe("CESKA_POSTA");
  });
  it("does not skip missing delivery, payment or addresses", () => {
    const draft = validDraft();
    expect(getReachableStep(3, cart, draft, methods, paymentMethods)).toBe(3);
    expect(getReachableStep(3, cart, draft, [], paymentMethods)).toBe(1);
    expect(getReachableStep(3, cart, draft, methods, [])).toBe(1);
    expect(getReachableStep(3, cart, { ...draft, email: "invalid" }, methods, paymentMethods)).toBe(
      2,
    );
    expect(getReachableStep(3, { lines: [], version: 3 }, draft, methods, paymentMethods)).toBe(0);
  });
  it("uses the owner shipping price but never fabricates tax or a total", () => {
    // The total comes only from the OntOS quote.
    expect(getCheckoutTotals(cart, validDraft(), methods)).toEqual({
      net: null,
      payment: 0,
      shipping: 12_900,
      subtotal: 61,
      total: null,
      vat: null,
    });
  });
  it("shows the selected owner payment fee and leaves the total to the quote", () => {
    expect(
      getCheckoutTotals(
        cart,
        { ...validDraft(), paymentMethodId: "ONLINE_GATEWAY" },
        methods,
        feePaymentMethods,
      ),
    ).toEqual({
      net: null,
      payment: 250,
      shipping: 12_900,
      subtotal: 61,
      total: null,
      vat: null,
    });
  });
  it("validates another address only while enabled", () => {
    expect(validateAddresses(validDraft())).toEqual({});
    expect(validateAddresses({ ...validDraft(), differentDeliveryAddress: true })).toHaveProperty(
      "delivery.street",
    );
  });
  it("round trips incomplete drafts and rejects malformed storage", () => {
    const draft = createCheckoutDraft();
    expect(parseCheckoutDraft(JSON.stringify({ draft, version: 1 }))).toEqual(draft);
    expect(parseCheckoutDraft("broken")).toEqual(draft);
    expect(
      parseCheckoutDraft(JSON.stringify({ draft: { ...draft, billing: null }, version: 1 })),
    ).toEqual(draft);
  });
});
