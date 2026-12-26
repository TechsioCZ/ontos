import {
  StorefrontCheckoutAddressSchema,
  StorefrontCheckoutContactSchema,
} from '@app/commerce-storefront-api-contracts/checkout';
import { Schema } from 'effect';
import type { Types } from 'effect';

import type { CheckoutChoices, CheckoutReview } from './checkout-model.ts';

/*
 * The draft of the Checkout form: what the customer types, held in the one form model of module UI (effect-form). The
 * draft is the customer's until they send it; only a part they completed is sent, so the owners report what is still
 * missing and nothing half-typed is ever taken as an answer. The checks here are only of format: every decision of what
 * may be bought, delivered or paid is the owners'.
 */

export interface CheckoutDraft {
  readonly deliveryOfferId: string;
  readonly destinationAddressLine1: string;
  readonly destinationCity: string;
  readonly destinationCountryCode: string;
  readonly destinationPostalCode: string;
  readonly destinationRecipientName: string;
  readonly email: string;
  readonly invoiceAddressLine1: string;
  readonly invoiceCity: string;
  readonly invoiceCountryCode: string;
  readonly invoicePostalCode: string;
  readonly invoiceRecipientName: string;
  readonly name: string;
  readonly paymentMethodId: string;
  readonly phone: string;
  readonly sameAsInvoice: boolean;
}

type Address = NonNullable<CheckoutChoices['invoice']>;

const sameAddress = (left: Address | undefined, right: Address | undefined): boolean =>
  left?.addressLine1 === right?.addressLine1 &&
  left?.city === right?.city &&
  left?.countryCode === right?.countryCode &&
  left?.postalCode === right?.postalCode &&
  left?.recipientName === right?.recipientName;

const addressDraftOf = (address: Address | undefined) => ({
  addressLine1: address?.addressLine1 ?? '',
  city: address?.city ?? '',
  countryCode: address?.countryCode ?? '',
  postalCode: address?.postalCode ?? '',
  recipientName: address?.recipientName ?? '',
});

/** The draft the form starts from: the choices the Cart already holds, and nothing chosen that the customer did not. */
export const draftOf = (choices: CheckoutChoices): CheckoutDraft => {
  const invoice = addressDraftOf(choices.invoice);
  const destination = addressDraftOf(choices.destination);
  return {
    deliveryOfferId: choices.deliveryOfferId ?? '',
    destinationAddressLine1: destination.addressLine1,
    destinationCity: destination.city,
    destinationCountryCode: destination.countryCode,
    destinationPostalCode: destination.postalCode,
    destinationRecipientName: destination.recipientName,
    email: choices.contact?.email ?? '',
    invoiceAddressLine1: invoice.addressLine1,
    invoiceCity: invoice.city,
    invoiceCountryCode: invoice.countryCode,
    invoicePostalCode: invoice.postalCode,
    invoiceRecipientName: invoice.recipientName,
    name: choices.contact?.name ?? '',
    paymentMethodId: choices.paymentMethodId ?? '',
    phone: choices.contact?.phone ?? '',
    sameAsInvoice: choices.destination === undefined || sameAddress(choices.destination, choices.invoice),
  };
};

const isContact = Schema.is(StorefrontCheckoutContactSchema);
const isAddress = Schema.is(StorefrontCheckoutAddressSchema);

const contactOf = (draft: CheckoutDraft): CheckoutChoices['contact'] => {
  const contact: Types.Mutable<NonNullable<CheckoutChoices['contact']>> = {
    email: draft.email.trim(),
    name: draft.name.trim(),
  };
  const phone = draft.phone.trim();
  if (phone !== '') {
    contact.phone = phone;
  }
  return isContact(contact) ? contact : undefined;
};

const addressOf = (draft: CheckoutDraft, part: 'destination' | 'invoice'): Address | undefined => {
  const address = {
    addressLine1: draft[`${part}AddressLine1`].trim(),
    city: draft[`${part}City`].trim(),
    countryCode: draft[`${part}CountryCode`].trim().toUpperCase(),
    postalCode: draft[`${part}PostalCode`].trim(),
    recipientName: draft[`${part}RecipientName`].trim(),
  };
  return isAddress(address) ? address : undefined;
};

/**
 * Every choice the customer stated, whole: a part that is not complete is left out, and an option the latest answer no
 * longer offers is no choice (it is reported by the owners, never replaced here). The payment term the Cart holds is kept.
 */
export const choicesOf = (draft: CheckoutDraft, review: CheckoutReview): CheckoutChoices => {
  const choices: Types.Mutable<CheckoutChoices> = {};
  const contact = contactOf(draft);
  const invoice = addressOf(draft, 'invoice');
  const destination = draft.sameAsInvoice ? invoice : addressOf(draft, 'destination');
  if (contact !== undefined) {
    choices.contact = contact;
  }
  if (invoice !== undefined) {
    choices.invoice = invoice;
  }
  if (destination !== undefined) {
    choices.destination = destination;
  }
  if (review.deliveryOffers.some((offer) => offer.deliveryOfferId === draft.deliveryOfferId)) {
    choices.deliveryOfferId = draft.deliveryOfferId;
  }
  if (review.paymentMethods.some((method) => method.paymentMethodId === draft.paymentMethodId)) {
    choices.paymentMethodId = draft.paymentMethodId;
  }
  if (review.choices.paymentTermId !== undefined) {
    choices.paymentTermId = review.choices.paymentTermId;
  }
  return choices;
};

const sameChoices = (left: CheckoutChoices, right: CheckoutChoices): boolean =>
  left.contact?.email === right.contact?.email &&
  left.contact?.name === right.contact?.name &&
  left.contact?.phone === right.contact?.phone &&
  sameAddress(left.invoice, right.invoice) &&
  sameAddress(left.destination, right.destination) &&
  left.deliveryOfferId === right.deliveryOfferId &&
  left.paymentMethodId === right.paymentMethodId &&
  left.paymentTermId === right.paymentTermId;

/**
 * Whether the draft states something the review was not made of: then the review shown is not of what the customer
 * typed, and it is to be checked again before anything is submitted.
 */
export const isDraftChanged = (draft: CheckoutDraft, review: CheckoutReview): boolean =>
  !sameChoices(choicesOf(draft, review), choicesOf(draftOf(review.choices), review));
