import { describe, expect, it } from "@rstest/core";
import type { CartState } from "@/features/cart/cart-state";
import {
  createCheckoutDraft,
  getCheckoutTotals,
  getReachableStep,
  ORDER_NOTE_MAX_LENGTH,
  parseCheckoutDraft,
  selectDelivery,
  validateAddresses,
  validateMethods,
} from "@/features/checkout/checkout-state";

const check = (vatId: string) =>
  validateAddresses({ ...createCheckoutDraft(), vatId }, ["CZ"]).vatId;
it("requires a Czech DIČ with 8–10 digits only when entered", () => {
  expect(check("")).toBeUndefined();
  expect(check(" cz01234567 ")).toBeUndefined();
  expect(check("CZ1234567890")).toBeUndefined();
  expect(check("CZ1234567")).toBeDefined();
  expect(check("CZ01234567X")).toBeDefined();
});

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
const paymentMethods = [
  {
    id: "CASH_ON_DELIVERY",
    priceMinor: 0,
    shippingMethodIds: ["PPL"],
    title: "Platba v hotovosti",
  },
];
const feePaymentMethods = [
  {
    id: "ONLINE_GATEWAY",
    priceMinor: 250,
    shippingMethodIds: ["PPL"],
    title: "Platba kartou (demo)",
  },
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
  paymentMethodId: "CASH_ON_DELIVERY",
});
const czech = ["CZ"];
const slovakAddress = {
  city: "Bratislava",
  country: "SK",
  firstName: "Zákazník",
  lastName: "Test",
  phone: "+421905123456",
  postalCode: "811 01",
  street: "Hlavná 1",
};
describe("checkout state with owner-supplied methods", () => {
  it("starts empty rather than inventing customer data", () => {
    const draft = createCheckoutDraft();
    expect(draft.email).toBe("");
    expect(draft.billing.firstName).toBe("");
    expect(draft.billing.street).toBe("");
    expect(validateAddresses(draft, czech)).toHaveProperty("billing.street");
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
    const withDelivery = { ...validDraft(), differentDeliveryAddress: true };
    expect(selectDelivery(withDelivery, "OSOBNI_ODBER").differentDeliveryAddress).toBe(false);
    expect(selectDelivery(withDelivery, "PPL").differentDeliveryAddress).toBe(true);
  });
  it("keeps a payment valid only with the deliveries the owner pairs it with", () => {
    const online = [
      {
        id: "ONLINE_GATEWAY",
        priceMinor: 0,
        shippingMethodIds: ["PPL", "DPD", "OSOBNI_ODBER"],
        title: "Platba kartou",
      },
    ];
    const withToptrans = [...methods, { id: "TOPTRANS", priceMinor: 59_000, title: "Toptrans" }];
    expect(
      validateMethods({ ...validDraft(), paymentMethodId: "ONLINE_GATEWAY" }, withToptrans, online),
    ).toEqual({});
    expect(
      validateMethods(
        { ...validDraft(), deliveryId: "TOPTRANS", paymentMethodId: "ONLINE_GATEWAY" },
        withToptrans,
        online,
      ),
    ).toHaveProperty("paymentMethodId");
  });
  it("leaves payment to the shopper like delivery: nothing is pre-selected", () => {
    const draft = { ...createCheckoutDraft(), deliveryId: "PPL" };
    expect(draft.paymentMethodId).toBe("");
    expect(validateMethods(draft, methods, paymentMethods)).toHaveProperty("paymentMethodId");
  });
  it("does not skip missing delivery, payment or addresses", () => {
    const draft = validDraft();
    expect(getReachableStep(3, cart, draft, methods, paymentMethods, czech)).toBe(3);
    expect(getReachableStep(3, cart, draft, [], paymentMethods, czech)).toBe(1);
    expect(getReachableStep(3, cart, draft, methods, [], czech)).toBe(1);
    expect(
      getReachableStep(3, cart, { ...draft, email: "invalid" }, methods, paymentMethods, czech),
    ).toBe(2);
    expect(
      getReachableStep(3, { lines: [], version: 3 }, draft, methods, paymentMethods, czech),
    ).toBe(0);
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
    expect(validateAddresses(validDraft(), czech)).toEqual({});
    expect(
      validateAddresses({ ...validDraft(), differentDeliveryAddress: true }, czech),
    ).toHaveProperty("delivery.street");
  });
  it("accepts addresses only in the market's countries, each with its own postal code format", () => {
    const slovak = { ...validDraft(), billing: slovakAddress };
    expect(validateAddresses(slovak, ["SK"])).toEqual({});
    expect(validateAddresses(slovak, czech)).toHaveProperty("billing.country");
    expect(validateAddresses(validDraft(), ["SK"])).toHaveProperty("billing.country");
    expect(
      validateAddresses({ ...slovak, billing: { ...slovakAddress, postalCode: "8110" } }, ["SK"]),
    ).toHaveProperty("billing.postalCode");
    // A different delivery address may be in another of the market's countries.
    expect(
      validateAddresses(
        { ...validDraft(), delivery: slovakAddress, differentDeliveryAddress: true },
        ["CZ", "SK"],
      ),
    ).toEqual({});
    // A region without member countries (`EU`) offers none: no address is accepted.
    expect(validateAddresses(validDraft(), [])).toHaveProperty("billing.country");
  });
  it("checks other countries' postal codes by the generic rule and phones in international form", () => {
    const austrian = {
      ...slovakAddress,
      country: "AT",
      phone: "+436641234567",
      postalCode: "1010",
    };
    const draft = { ...validDraft(), billing: austrian };
    expect(validateAddresses(draft, ["AT"])).toEqual({});
    expect(
      validateAddresses({ ...draft, billing: { ...austrian, postalCode: "1" } }, ["AT"]),
    ).toHaveProperty("billing.postalCode");
    expect(
      validateAddresses({ ...draft, billing: { ...austrian, phone: "664 123 45" } }, ["AT"]),
    ).toHaveProperty("billing.phone");
  });
  it("limits the shopper's note to what the order stores", () => {
    const note = "Zavolejte prosím před doručením.";
    expect(validateAddresses({ ...validDraft(), note }, czech)).toEqual({});
    expect(
      validateAddresses({ ...validDraft(), note: "x".repeat(ORDER_NOTE_MAX_LENGTH) }, czech),
    ).toEqual({});
    expect(
      validateAddresses({ ...validDraft(), note: "x".repeat(ORDER_NOTE_MAX_LENGTH + 1) }, czech),
    ).toHaveProperty("note");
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
