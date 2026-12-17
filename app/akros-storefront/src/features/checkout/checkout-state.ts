import { Schema } from "effect";
import { hasProperty, isObjectOrArray } from "effect/Predicate";
import { getCartSubtotal } from "@/features/cart/cart-state";
import type { CartState } from "@/features/cart/cart-state";
import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";

/** Validation messages of the market (`checkout.validation`); the order route validates with the Czech ones. */
export type CheckoutValidationMessages = Dictionary["checkout"]["validation"];

export interface DeliveryMethod {
  id: string;
  priceMinor: number;
  title: string;
}

export interface PaymentMethod {
  id: string;
  priceMinor: number;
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
  delivery: CheckoutAddress;
  deliveryId: string;
  differentDeliveryAddress: boolean;
  email: string;
  paymentMethodId: string;
  vatId: string;
}

export type CheckoutErrors = Record<string, string>;
export const createCheckoutDraft = (): CheckoutDraft => ({
  deliveryId: "",
  email: "",
  // Cash is the only currently offered method; keep it explicitly selected in the draft.
  paymentMethodId: "CASH_ON_DELIVERY",
  // Business details follow the delivery choice and contact in persisted drafts.
  company: "",
  companyId: "",
  vatId: "",
  // Preserve the persisted billing, delivery, then address-selection order.
  billing: {
    firstName: "",
    lastName: "",
    street: "",
    // Locality follows the recipient and street in the stored address.
    city: "",
    postalCode: "",
    // Country and phone complete the stored address.
    country: "CZ",
    phone: "",
  },
  delivery: {
    firstName: "",
    lastName: "",
    street: "",
    // Locality follows the recipient and street in the stored address.
    city: "",
    postalCode: "",
    // Country and phone complete the stored address.
    country: "CZ",
    phone: "",
  },
  differentDeliveryAddress: false,
});

export const getDelivery = (draft: CheckoutDraft, methods: readonly DeliveryMethod[]) =>
  methods.find((method) => method.id === draft.deliveryId);
export const getPayment = (draft: CheckoutDraft, methods: readonly PaymentMethod[]) =>
  methods.find((method) => method.id === draft.paymentMethodId);
export const getDeliveryAddress = (draft: CheckoutDraft) =>
  draft.differentDeliveryAddress ? draft.delivery : draft.billing;

export const getDeliveryLocation = (draft: CheckoutDraft): string => {
  const address = getDeliveryAddress(draft);
  return `${address.street}, ${address.postalCode} ${address.city}`;
};

export const selectDelivery = (draft: CheckoutDraft, deliveryId: string): CheckoutDraft => ({
  ...draft,
  deliveryId,
});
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
  const deliveryMissing = !getDelivery(draft, methods);
  const paymentMissing = !getPayment(draft, paymentMethods);
  if (deliveryMissing && paymentMissing) {
    return { deliveryId: messages.deliveryRequired, paymentMethodId: messages.paymentRequired };
  }
  if (deliveryMissing) {
    return { deliveryId: messages.deliveryRequired };
  }
  if (paymentMissing) {
    return { paymentMethodId: messages.paymentRequired };
  }
  return {};
};

export const validateAddresses = (
  draft: CheckoutDraft,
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
    if (!/^\d{3}\s?\d{2}$/u.test(address.postalCode.trim())) {
      errors[`${prefix}.postalCode`] = messages.postalCode;
    }
    if (address.country !== "CZ") {
      errors[`${prefix}.country`] = messages.country;
    }
    if (!/^(?:\+420)?\d{9}$/u.test(address.phone.replaceAll(/[\s()-]/gu, ""))) {
      errors[`${prefix}.phone`] = messages.phone;
    }
  };
  validateAddress(draft.billing, "billing");
  if (draft.differentDeliveryAddress) {
    validateAddress(draft.delivery, "delivery");
  }
  if (draft.companyId && !/^\d{8}$/u.test(draft.companyId.trim())) {
    errors.companyId = messages.companyId;
  }
  return errors;
};

export const getReachableStep = (
  target: number,
  cart: CartState,
  draft: CheckoutDraft,
  methods: readonly DeliveryMethod[],
  paymentMethods: readonly PaymentMethod[],
): number => {
  if (cart.lines.length === 0) {
    return 0;
  }
  if (target > 1 && Object.keys(validateMethods(draft, methods, paymentMethods)).length) {
    return 1;
  }
  if (target > 2 && Object.keys(validateAddresses(draft)).length) {
    return 2;
  }
  return Math.max(0, Math.min(target, 3));
};

export interface CheckoutTotals {
  /** Net and VAT come only from the OntOS server quote. */
  net: number | null;
  payment: number;
  shipping: number | null;
  /** The goods' gross, net first; null while a line has no verified net price. */
  subtotal: number | null;
  /** The order's total comes only from the OntOS quote (shipping is added as a fixed gross there). */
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
  const shipping = getDelivery(draft, methods)?.priceMinor ?? null;
  const payment = getPayment(draft, paymentMethods)?.priceMinor ?? 0;
  return {
    subtotal,
    // Keep subtotal, shipping, payment, total, then tax in the public totals order.
    shipping,
    // Payment and total precede the server-only tax amounts.
    payment,
    total: null,
    // Tax amounts remain unavailable until quoted by OntOS.
    net: null,
    vat: null,
  };
};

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
