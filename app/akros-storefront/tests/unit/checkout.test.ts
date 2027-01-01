import { defaultAkrosParcelSettings } from "@app/merchandise-storefront-contracts/akros-shipping";
import { shippingForCart } from "@/features/checkout/shipping-for-cart";
import { describe, expect, it } from "@rstest/core";
import { cartLineKey } from "@/features/cart/cart-state";
import type { CartState } from "@/features/cart/cart-state";
import { cuttingNotePrefix } from "@/features/checkout/cutting-note";
import {
  clampCuttingNote,
  clampOrderNote,
  createCheckoutDraft,
  cuttingNoteInputMaxLength,
  getCheckoutTotals,
  getReachableStep,
  ORDER_NOTE_MAX_LENGTH,
  orderDraft,
  orderNoteInputMaxLength,
  parseCheckoutDraft,
  selectDelivery,
  shownPaymentsOf,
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
    expect(selectDelivery(validDraft(), "CESKA_POSTA", paymentMethods).deliveryId).toBe(
      "CESKA_POSTA",
    );
    const withDelivery = { ...validDraft(), differentDeliveryAddress: true };
    expect(
      selectDelivery(withDelivery, "OSOBNI_ODBER", paymentMethods).differentDeliveryAddress,
    ).toBe(false);
    expect(selectDelivery(withDelivery, "PPL", paymentMethods).differentDeliveryAddress).toBe(true);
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
  it("rounds VAT once for the goods and leaves tax and total to the owner quote", () => {
    const line = {
      ...cart.lines[0],
      priceExcludingVatMinor: 80,
      priceMinor: 97,
      quantity: 200,
      stockCount: 1000,
    };
    expect(getCheckoutTotals({ ...cart, lines: [line] }, validDraft(), [])).toMatchObject({
      net: null,
      shipping: null,
      subtotal: 19_360,
      total: null,
      vat: null,
    });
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
  it("limits the shopper's note to 160 characters, including Czech diacritics", () => {
    const note = "Zavolejte prosím před doručením.";
    expect(validateAddresses({ ...validDraft(), note }, czech)).toEqual({});
    expect(ORDER_NOTE_MAX_LENGTH).toBe(160);
    const full = "ěščřžýáíéůú".repeat(16).slice(0, 160);
    expect(full).toHaveLength(ORDER_NOTE_MAX_LENGTH);
    expect(validateAddresses({ ...validDraft(), note: full }, czech)).toEqual({});
    expect(validateAddresses({ ...validDraft(), note: `${full}X` }, czech)).toHaveProperty("note");
  });
  it("clamps the main and cutting notes to their combined 160-character serialized total", () => {
    const [line] = cart.lines;
    if (line === undefined) {
      throw new Error("Missing cart line");
    }
    const key = cartLineKey(line);
    const prefix = cuttingNotePrefix(line);
    const note = "x".repeat(100);
    const request = "2 × 500 mm";
    const cuttingNotes = { [key]: request };
    const draft = { ...validDraft(), cuttingNotes, note };
    expect(orderDraft(draft, cart).note).toBe(`${note}\n${prefix}${request}`);
    expect(orderNoteInputMaxLength(cart.lines, cuttingNotes)).toBe(
      ORDER_NOTE_MAX_LENGTH - 1 - prefix.length - request.length,
    );
    expect(clampOrderNote("x".repeat(200), cart.lines, cuttingNotes)).toHaveLength(
      ORDER_NOTE_MAX_LENGTH - 1 - prefix.length - request.length,
    );
    expect(cuttingNoteInputMaxLength(key, cart.lines, note, cuttingNotes)).toBe(
      ORDER_NOTE_MAX_LENGTH - note.length - 1 - prefix.length,
    );
    expect(clampCuttingNote(key, "y".repeat(200), cart.lines, note, cuttingNotes)).toHaveLength(
      ORDER_NOTE_MAX_LENGTH - note.length - 1 - prefix.length,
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

describe("delivery changes", () => {
  const pickup = { id: "OSOBNI_ODBER", priceMinor: 0, title: "Pickup" };
  const offers = [{ ...pickup, pickupBranches: [{ code: "011", title: "Ostrava" }] }] as const;
  const cash = [
    { id: "CASH_AT_STORE", priceMinor: 0, shippingMethodIds: [pickup.id], title: "Cash" },
  ];
  const draft = { ...validDraft(), deliveryId: pickup.id, paymentMethodId: "CASH_AT_STORE" };

  it("requires a currently offered branch only for configured pickup", () => {
    expect(validateMethods(draft, [pickup], cash)).toEqual({});
    expect(getReachableStep(3, cart, draft, offers, cash, czech)).toBe(1);
    expect(getReachableStep(3, cart, { ...draft, pickupBranch: "001" }, offers, cash, czech)).toBe(
      1,
    );
    const chosen = { ...draft, pickupBranch: "011" } as const;
    expect(getReachableStep(3, cart, chosen, offers, cash, czech)).toBe(3);
    expect(validateMethods(chosen, [{ ...pickup, pickupBranches: [] }], cash)).toHaveProperty(
      "pickupBranch",
    );
    expect(parseCheckoutDraft(JSON.stringify({ draft: chosen, version: 1 }))).toEqual(chosen);
    expect(selectDelivery(chosen, "PPL", cash)).not.toHaveProperty("pickupBranch");
  });

  it("does not revive a gateway payment after switching through TOPTRANS", () => {
    const gateway = { ...validDraft(), paymentMethodId: "ONLINE_GATEWAY" };
    expect(selectDelivery(gateway, "PPL", feePaymentMethods).paymentMethodId).toBe(
      "ONLINE_GATEWAY",
    );
    const freight = selectDelivery(gateway, "TOPTRANS", feePaymentMethods);
    expect(freight.paymentMethodId).toBe("");
    expect(selectDelivery(freight, "PPL", feePaymentMethods).paymentMethodId).toBe("");
  });
});

describe("shipping offers for the priced cart", () => {
  const offer = {
    methods,
    parcelTariffs: {
      ...defaultAkrosParcelSettings,
      PPL: { ...defaultAkrosParcelSettings.PPL, maxWeightGrams: 20_000 },
    },
    paymentMethods,
  };
  const price = (net: number, lengthMm: number, parcelWeightGrams?: number) =>
    shippingForCart(
      offer,
      {
        ...cart,
        lines: cart.lines.map((line) => ({
          ...line,
          lengthMm,
          parcelWeightGrams,
          priceExcludingVatMinor: net,
          quantity: 1,
        })),
      },
      "PPL",
    );
  it("uses VAT-inclusive goods only and waives both fees at the exact threshold", () => {
    // 2479.33 × 1.21 = 2999.99 Kč after VAT rounding; one more haléř reaches 3000.00.
    expect(price(247_933, 1200, 20_000)).toMatchObject({
      methods: [{ priceMinor: 13_000 }],
      paymentMethods: [{ priceMinor: 4000 }],
    });
    expect(price(247_934, 1200, 20_000)).toMatchObject({
      methods: [{ priceMinor: 0 }],
      paymentMethods: [{ priceMinor: 0 }],
    });
  });
  it("includes COD in TOPTRANS freight without treating the estimate as free shipping or a charge", () => {
    const toptrans = { fromMinor: 24_000, id: "TOPTRANS", priceMinor: 0, title: "Toptrans" };
    const freight = {
      methods: [...methods, toptrans],
      paymentMethods: [
        ...feePaymentMethods,
        { ...paymentMethods[0], priceMinor: 4000, shippingMethodIds: ["PPL", "TOPTRANS"] },
      ],
    };
    const draft = { ...validDraft(), deliveryId: toptrans.id };
    const options = shippingForCart(freight, cart, draft.deliveryId);
    expect(options).not.toBeNull();
    const payments = options?.paymentMethods ?? [];
    expect(shownPaymentsOf(draft, freight.methods, payments)).toMatchObject({
      payments: [{ id: "CASH_ON_DELIVERY", priceMinor: 0 }],
      selectedId: "CASH_ON_DELIVERY",
    });
    expect(getCheckoutTotals(cart, draft, freight.methods, payments)).toMatchObject({
      payment: 0,
      shipping: 0,
      shippingFromMinor: 24_000,
      subtotal: 61,
      total: null,
    });
    const parcel = shippingForCart({ ...freight, parcelTariffs: offer.parcelTariffs }, cart, "PPL");
    const back = selectDelivery(draft, "PPL", payments);
    const totals = getCheckoutTotals(cart, back, parcel?.methods ?? [], parcel?.paymentMethods);
    expect(totals.shippingFromMinor).toBeUndefined();
    expect(totals).toMatchObject({ payment: 4000, shipping: 13_000 });
    expect(shippingForCart(freight, cart, "PPL")).toBe(freight);
  });
  it("keeps the parcel COD rates and excludes COD from the owner's Smart offers", () => {
    const offers = {
      ...offer,
      methods: ["PPL", "DPD", "PPL_SMART"].map((id) => ({ id, priceMinor: 0, title: id })),
      paymentMethods: [{ ...paymentMethods[0], shippingMethodIds: ["PPL", "DPD"] }],
    };
    for (const [deliveryId, shipping, payment] of [
      ["PPL", 13_000, 4000],
      ["DPD", 15_000, 5000],
    ] as const) {
      const options = shippingForCart(offers, cart, deliveryId);
      const draft = { ...validDraft(), deliveryId };
      expect(
        getCheckoutTotals(cart, draft, options?.methods ?? [], options?.paymentMethods),
      ).toMatchObject({
        payment,
        shipping,
      });
    }
    const smart = selectDelivery(validDraft(), "PPL_SMART", offers.paymentMethods);
    expect(shownPaymentsOf(smart, offers.methods, offers.paymentMethods).payments).toEqual([]);
    expect(smart.paymentMethodId).toBe("");
  });
  it("allows an unknown weight but respects every known limit and leaves other market offers unchanged", () => {
    expect(price(100, 1200)?.methods).toHaveLength(1);
    expect(price(100, 1201)?.methods).toEqual([]);
    expect(price(100, 1200, 20_001)?.methods).toEqual([]);
    const ordinary = { methods, paymentMethods };
    expect(shippingForCart(ordinary, cart, "PPL")).toBe(ordinary);
  });
});
