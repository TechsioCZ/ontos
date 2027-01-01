import { AkrosPickupBranchSchema } from "@app/merchandise-storefront-contracts/akros-shipping";
import type { AkrosPickupBranch } from "@app/merchandise-storefront-contracts/akros-shipping";
import { acceptsCuttingNote, cuttingNotePrefix, serializeCuttingNotes } from "./cutting-note";
import type { CuttingNotes } from "./cutting-note";
import { Schema } from "effect";
import { hasProperty, isObjectOrArray } from "effect/Predicate";
import { cartLineKey, getCartSubtotal } from "@/features/cart/cart-state";
import type { CartLine, CartState } from "@/features/cart/cart-state";
import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";

/** Validation messages of the market (`checkout.validation`); the order route validates with the Czech ones. */
export type CheckoutValidationMessages = Dictionary["checkout"]["validation"];

export interface DeliveryMethod {
  /** Freight still to be confirmed. The zero in priceMinor is not a free delivery. */
  fromMinor?: number;
  id: string;
  pickupBranches?: readonly { readonly code: AkrosPickupBranch; readonly title: string }[];
  priceMinor: number;
  title: string;
}

export interface PaymentMethod {
  id: string;
  priceMinor: number;
  /** The shipping methods this payment goes with (cash at the store only with pickup, cash on delivery with a carrier). */
  shippingMethodIds: readonly string[];
  title: string;
}

/** Steps of the cart and the order; the title comes from the market dictionary (`checkout.steps`). */
export const checkoutSteps = [
  {
    key: "cart",
    // Keep the public step key order: identity, then destination.
    href: "/kosik",
  },
  {
    key: "delivery",
    // Keep the public step key order: identity, then destination.
    href: "/kosik/doprava-platba",
  },
  {
    key: "address",
    // Keep the public step key order: identity, then destination.
    href: "/kosik/dodaci-udaje",
  },
  {
    key: "summary",
    // Keep the public step key order: identity, then destination.
    href: "/kosik/shrnuti",
  },
] as const;

export interface CheckoutAddress {
  city: string;
  country: string;
  firstName: string;
  lastName: string;
  phone: string;
  postalCode: string;
  street: string;
}

export interface CheckoutDraft {
  billing: CheckoutAddress;
  company: string;
  companyId: string;
  cuttingNotes?: CuttingNotes;
  delivery: CheckoutAddress;
  deliveryId: string;
  differentDeliveryAddress: boolean;
  email: string;
  /** The shopper's own message to the seller; stored as the order's note. */
  note: string;
  paymentMethodId: string;
  pickupBranch?: AkrosPickupBranch;
  shipTogether?: boolean;
  vatId: string;
}

/** Keep per-line edits local. Review, validation and submission use the same live cart. */
export const orderDraft = (
  { cuttingNotes = {}, ...draft }: CheckoutDraft,
  cart: CartState,
): CheckoutDraft => ({
  ...draft,
  note: serializeCuttingNotes(draft.note, cart.lines, cuttingNotes),
});

/** The longest order note ABRA accepts (`PlaceStorefrontOrder.note`); a longer one rejects the whole order. */
export const ORDER_NOTE_MAX_LENGTH = 160;

/** Longest raw main note value keeping the serialized order note within the limit. */
export const orderNoteInputMaxLength = (
  lines: readonly CartLine[],
  cuttingNotes: CuttingNotes | undefined,
): number => {
  const cutting = serializeCuttingNotes("", lines, cuttingNotes ?? {});
  return cutting === ""
    ? ORDER_NOTE_MAX_LENGTH
    : Math.max(0, ORDER_NOTE_MAX_LENGTH - cutting.length - 1);
};

export const clampOrderNote = (
  note: string,
  lines: readonly CartLine[],
  cuttingNotes: CuttingNotes | undefined,
): string => note.slice(0, orderNoteInputMaxLength(lines, cuttingNotes));

/** Longest raw cutting-note value for one material line keeping the serialized order note within the limit. */
export const cuttingNoteInputMaxLength = (
  key: string,
  lines: readonly CartLine[],
  note: string,
  cuttingNotes: CuttingNotes | undefined,
): number => {
  const line = lines.find((entry) => acceptsCuttingNote(entry) && cartLineKey(entry) === key);
  if (line === undefined) {
    return 0;
  }
  const others = serializeCuttingNotes(note, lines, { ...cuttingNotes, [key]: "" });
  const separator = others === "" ? 0 : 1;
  return Math.max(
    0,
    ORDER_NOTE_MAX_LENGTH - others.length - separator - cuttingNotePrefix(line).length,
  );
};

export const clampCuttingNote = (
  key: string,
  value: string,
  lines: readonly CartLine[],
  note: string,
  cuttingNotes: CuttingNotes | undefined,
): string => value.slice(0, cuttingNoteInputMaxLength(key, lines, note, cuttingNotes));

export type CheckoutErrors = Record<string, string>;
export const createCheckoutDraft = (): CheckoutDraft => ({
  deliveryId: "",
  email: "",
  // Payment is the shopper's explicit choice, exactly like delivery.
  paymentMethodId: "",
  // Business details follow the delivery choice and contact in persisted drafts.
  company: "",
  companyId: "",
  note: "",
  vatId: "",
  // Preserve the persisted billing, delivery, then address-selection order.
  billing: {
    firstName: "",
    lastName: "",
    street: "",
    // Locality follows the recipient and street in the stored address.
    city: "",
    postalCode: "",
    // Country and phone complete the stored address; the country is one of the market's (see validateAddresses).
    country: "",
    phone: "",
  },
  delivery: {
    firstName: "",
    lastName: "",
    street: "",
    // Locality follows the recipient and street in the stored address.
    city: "",
    postalCode: "",
    // Country and phone complete the stored address; the country is one of the market's (see validateAddresses).
    country: "",
    phone: "",
  },
  differentDeliveryAddress: false,
});

export const getDelivery = (draft: CheckoutDraft, methods: readonly DeliveryMethod[]) =>
  methods.find((method) => method.id === draft.deliveryId);
/** The payments that go with the chosen delivery; none until a delivery is chosen. */
export const paymentsForDelivery = (draft: CheckoutDraft, methods: readonly PaymentMethod[]) =>
  methods.filter((method) => method.shippingMethodIds.includes(draft.deliveryId));
/**
 * The payments the delivery step lists (all until a delivery is chosen, then the ones that go with it) and the listed
 * one the draft names ("" when its choice is not listed).
 */
export const shownPaymentsOf = (
  draft: CheckoutDraft,
  methods: readonly DeliveryMethod[],
  paymentMethods: readonly PaymentMethod[],
) => {
  const payments =
    getDelivery(draft, methods) === undefined
      ? paymentMethods
      : paymentsForDelivery(draft, paymentMethods);
  const selectedId = payments.some((method) => method.id === draft.paymentMethodId)
    ? draft.paymentMethodId
    : "";
  return { payments, selectedId };
};
/** The chosen payment, only while it goes with the chosen delivery: another delivery makes it a choice to make again. */
export const getPayment = (draft: CheckoutDraft, methods: readonly PaymentMethod[]) =>
  paymentsForDelivery(draft, methods).find((method) => method.id === draft.paymentMethodId);
export const getDeliveryAddress = (draft: CheckoutDraft) =>
  draft.differentDeliveryAddress ? draft.delivery : draft.billing;

export const getDeliveryLocation = (draft: CheckoutDraft): string => {
  const address = getDeliveryAddress(draft);
  return `${address.street}, ${address.postalCode} ${address.city}`;
};

export const PICKUP_SHIPPING_METHOD = "OSOBNI_ODBER";
export const isPickupDelivery = (deliveryId: string | undefined): boolean =>
  deliveryId === PICKUP_SHIPPING_METHOD;

export const pickupBranchesOf = (delivery: DeliveryMethod | undefined) =>
  isPickupDelivery(delivery?.id) ? delivery?.pickupBranches : undefined;

export const selectedBranch = (draft: CheckoutDraft, delivery: DeliveryMethod | undefined) =>
  pickupBranchesOf(delivery)?.find((branch) => branch.code === draft.pickupBranch);

export const missingPickupBranch = (draft: CheckoutDraft, delivery: DeliveryMethod | undefined) =>
  pickupBranchesOf(delivery) !== undefined && selectedBranch(draft, delivery) === undefined;

export const selectDelivery = (
  draft: CheckoutDraft,
  deliveryId: string,
  paymentMethods: readonly PaymentMethod[],
): CheckoutDraft => {
  const next = { ...draft, deliveryId };
  // Personal pickup has no delivery address; switching to it returns the order to the billing address.
  if (isPickupDelivery(deliveryId)) {
    next.differentDeliveryAddress = false;
  } else {
    delete next.pickupBranch;
  }
  if (!getPayment(next, paymentMethods)) {
    next.paymentMethodId = "";
  }
  return next;
};
export const selectPayment = (draft: CheckoutDraft, paymentMethodId: string): CheckoutDraft => ({
  ...draft,
  paymentMethodId,
});

export const validateMethods = (
  draft: CheckoutDraft,
  methods: readonly DeliveryMethod[],
  paymentMethods: readonly PaymentMethod[],
  messages: CheckoutValidationMessages = cs.checkout.validation,
) => {
  const delivery = getDelivery(draft, methods);
  const errors: Partial<Record<"deliveryId" | "paymentMethodId" | "pickupBranch", string>> = {};
  if (!delivery) {
    errors.deliveryId = messages.deliveryRequired;
  } else if (missingPickupBranch(draft, delivery)) {
    errors.pickupBranch = messages.pickupBranchRequired;
  }
  if (!getPayment(draft, paymentMethods)) {
    errors.paymentMethodId = messages.paymentRequired;
  }
  return errors;
};

/** Postal code formats of countries that have one; any other country follows `otherPostalCode`. */
const postalCodeFormats = new Map([
  ["CZ", { example: "123 45", pattern: /^\d{3} ?\d{2}$/u }],
  ["PL", { example: "12-345", pattern: /^\d{2}-\d{3}$/u }],
  ["SK", { example: "123 45", pattern: /^\d{3} ?\d{2}$/u }],
]);
/** 3 to 12 letters, digits, spaces or hyphens, starting and ending with a letter or digit (the order's bounds). */
const otherPostalCode = /^[\p{L}\d][\p{L}\d -]{1,10}[\p{L}\d]$/u;
/** The phone input stores a valid number in E.164 (`+421905123456`); its country is the shopper's choice. */
const internationalPhone = /^\+[1-9]\d{6,14}$/u;

/** Customer step: contact, addresses in one of the market's `countries`, business details and the note. */
export const validateAddresses = (
  draft: CheckoutDraft,
  countries: readonly string[],
  messages: CheckoutValidationMessages = cs.checkout.validation,
) => {
  const errors: CheckoutErrors = {};
  if (!/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u.test(draft.email.trim())) {
    errors.email = messages.email;
  }
  const validateAddress = (address: CheckoutAddress, prefix: string) => {
    for (const key of ["firstName", "lastName", "street", "city"] as const) {
      if (!address[key].trim()) {
        errors[`${prefix}.${key}`] = messages.required;
      }
    }
    const postalCode = postalCodeFormats.get(address.country);
    if (!(postalCode?.pattern ?? otherPostalCode).test(address.postalCode.trim())) {
      errors[`${prefix}.postalCode`] = messages.postalCode(postalCode?.example ?? "");
    }
    if (!countries.includes(address.country)) {
      errors[`${prefix}.country`] = messages.country;
    }
    if (!internationalPhone.test(address.phone.replaceAll(/[\s()-]/gu, ""))) {
      errors[`${prefix}.phone`] = messages.phone;
    }
  };
  validateAddress(draft.billing, "billing");
  if (draft.differentDeliveryAddress) {
    validateAddress(draft.delivery, "delivery");
  }
  if (draft.vatId.trim() && !/^CZ\d{8,10}$/u.test(draft.vatId.trim().toUpperCase())) {
    errors.vatId = messages.vatId;
  }
  if (draft.companyId && !/^\d{8}$/u.test(draft.companyId.trim())) {
    errors.companyId = messages.companyId;
  }
  if (draft.note.trim().length > ORDER_NOTE_MAX_LENGTH) {
    errors.note = messages.note(ORDER_NOTE_MAX_LENGTH);
  }
  return errors;
};

export const getReachableStep = (
  target: number,
  cart: CartState,
  draft: CheckoutDraft,
  methods: readonly DeliveryMethod[],
  paymentMethods: readonly PaymentMethod[],
  countries: readonly string[],
): number => {
  if (cart.lines.length === 0) {
    return 0;
  }
  if (target > 1 && Object.keys(validateMethods(draft, methods, paymentMethods)).length) {
    return 1;
  }
  if (target > 2 && Object.keys(validateAddresses(orderDraft(draft, cart), countries)).length) {
    return 2;
  }
  return Math.max(0, Math.min(target, 3));
};

export interface CheckoutTotals {
  /** Net and VAT come only from the OntOS server quote. */
  net: number | null;
  payment: number;
  shipping: number | null;
  shippingFromMinor?: number;
  /** The goods' gross, net first; null while a line has no verified net price. */
  subtotal: number | null;
  /** The owner's quoted amount. With provisional freight this covers the goods only. */
  total: number | null;
  vat: number | null;
}

export const getCheckoutTotals = (
  cart: CartState,
  draft: CheckoutDraft,
  methods: readonly DeliveryMethod[],
  paymentMethods: readonly PaymentMethod[] = [],
): CheckoutTotals => {
  const subtotal = getCartSubtotal(cart);
  const delivery = getDelivery(draft, methods);
  const payment = getPayment(draft, paymentMethods)?.priceMinor ?? 0;
  return {
    subtotal,
    // Keep subtotal, shipping, payment, total, then tax in the public totals order.
    shipping: delivery?.priceMinor ?? null,
    shippingFromMinor: delivery?.fromMinor,
    // Payment and total precede the server-only tax amounts.
    payment,
    total: null,
    // Tax amounts remain unavailable until quoted by OntOS.
    net: null,
    vat: null,
  };
};

const isCuttingNotes = Schema.is(Schema.Record(Schema.String, Schema.String));
const isCheckoutText = Schema.is(Schema.String);
const isCheckoutFlag = Schema.is(Schema.Boolean);
const addressKeys = [
  "firstName",
  "lastName",
  "street",
  "city",
  "postalCode",
  "country",
  "phone",
] as const;
const draftKeys = [
  "deliveryId",
  "email",
  "paymentMethodId",
  "company",
  "companyId",
  "vatId",
  "note",
] as const;

// Draft guards accept structural objects, including arrays with the required named fields.
const checkoutAddressSchema = Schema.declare<CheckoutAddress>(
  (address): address is CheckoutAddress =>
    isObjectOrArray(address) &&
    addressKeys.every((key) => hasProperty(address, key) && isCheckoutText(address[key])),
);
const isCheckoutAddress = Schema.is(checkoutAddressSchema);
const checkoutDraftSchema = Schema.declare<CheckoutDraft>(
  (value): value is CheckoutDraft =>
    isObjectOrArray(value) &&
    (!hasProperty(value, "cuttingNotes") || isCuttingNotes(value.cuttingNotes)) &&
    (!hasProperty(value, "shipTogether") || isCheckoutFlag(value.shipTogether)) &&
    (!hasProperty(value, "pickupBranch") ||
      Schema.is(AkrosPickupBranchSchema)(value.pickupBranch)) &&
    draftKeys.every((key) => hasProperty(value, key) && isCheckoutText(value[key])) &&
    hasProperty(value, "differentDeliveryAddress") &&
    isCheckoutFlag(value.differentDeliveryAddress) &&
    hasProperty(value, "billing") &&
    isCheckoutAddress(value.billing) &&
    hasProperty(value, "delivery") &&
    isCheckoutAddress(value.delivery),
);

export const isCheckoutDraft = Schema.is(checkoutDraftSchema);
const isStoredCheckoutDraft = Schema.is(
  Schema.Struct({ draft: checkoutDraftSchema, version: Schema.Literal(1) }),
);

export const parseCheckoutDraft = (value: string | null): CheckoutDraft => {
  try {
    const parsed: unknown = JSON.parse(value ?? "null");
    if (isStoredCheckoutDraft(parsed)) {
      return parsed.draft;
    }
  } catch {
    /* An incomplete/corrupt local draft is safe to replace with defaults. */
  }
  return createCheckoutDraft();
};
