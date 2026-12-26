import { symmyCustomerRecordProjection } from '@app/shared-contracts/symmy';
import { createHash } from 'node:crypto';

import {
  symmyCustomerAddressRecordId,
  symmyCustomerChildSeed,
  symmyCustomerContactRecordId,
  symmyCustomerOccurrenceSeed,
  symmyGroupMembershipOccurrenceSeed,
  symmyGroupMembershipRecordSeed,
} from '@app/symmy-integration/symmy-internal-contracts';
import type { Schema } from 'effect';

/**
 * The public `POST /customers/batch` body and the identities the owner derives from it. The conformance suites seed
 * Privacy for an exact source occurrence before they submit, so they name the same occurrence the owner will derive.
 */
const hex = (value: string) => createHash('sha256').update(value).digest('hex');
const uuidFromDigest = (digest: string): string =>
  `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${'89ab'.charAt(Number.parseInt(digest.charAt(16), 16) % 4)}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;

/** The occurrence of the plan item `itemKey` (`customer-0`, `address-0-1`) of the request sent with `idempotencyKey`. */
export const customerOccurrenceId = (idempotencyKey: string, itemKey: string): string =>
  uuidFromDigest(hex(symmyCustomerOccurrenceSeed(idempotencyKey, itemKey)));

/** The occurrence of the plan item `itemKey` of a `POST /customer-groups/{code}/customers/batch` request. */
export const groupMembershipOccurrenceId = (input: Parameters<typeof symmyGroupMembershipOccurrenceSeed>[0]): string =>
  uuidFromDigest(hex(symmyGroupMembershipOccurrenceSeed(input)));

/** The source record of a customer id the owners accept as it is (at most 200 characters, no surrounding blanks). */
export const customerRecordId = (customerId: string): string =>
  symmyCustomerRecordProjection(
    customerId,
    (id) => id,
    (seed, name) => name(hex(seed)),
  );

export const groupMembershipRecordId = (group: string, customer: string): string =>
  `symmy-membership:${hex(symmyGroupMembershipRecordSeed(group, customerRecordId(customer)))}`;

export interface PublicAddress {
  readonly label?: string;
  readonly postalAddress: {
    readonly addressLine1: string;
    readonly addressLine2?: string;
    readonly city: string;
    readonly countryCode: string;
    readonly postalCode: string;
    readonly region?: string;
  };
  readonly purposes: readonly ('BILLING' | 'DELIVERY')[];
}

const childDigest = (customerId: string): string => hex(symmyCustomerChildSeed(customerRecordId(customerId)));

/** The source record the owner derives for one address slot of one customer; `ordinal` counts within the purposes. */
export const addressRecordId = (customerId: string, address: PublicAddress, ordinal = 0): string =>
  symmyCustomerAddressRecordId(childDigest(customerId), address, ordinal);

/** The source record the owner derives for one contact slot; `ordinal` counts within the kind and usage. */
export const contactRecordId = (
  customerId: string,
  contact: Parameters<typeof symmyCustomerContactRecordId>[1],
  ordinal = 0,
): string => symmyCustomerContactRecordId(childDigest(customerId), contact, ordinal);

export interface PublicCustomer {
  readonly addresses?: readonly PublicAddress[];
  readonly contacts?: readonly Schema.Json[];
  readonly customerId: string;
  readonly firstName: string;
  readonly kind: 'PERSON';
  readonly lastName: string;
}
export interface PublicOrganization {
  readonly addresses?: readonly PublicAddress[];
  readonly businessName: string;
  readonly contacts?: readonly Schema.Json[];
  readonly customerId: string;
  readonly kind: 'ORGANIZATION';
  readonly officialIdentifiers?: readonly Schema.Json[];
}

/** The body of `POST /customers/batch`, as a JSON value. */
export const customersBody = (...customers: readonly (PublicCustomer | PublicOrganization)[]) => ({ customers });

/** The qualified source of one plan item, as the owners and Privacy name it. */
export const customerItemSource = (
  authority: {
    readonly issuer: string;
    readonly namespace: string;
    readonly recordType: string;
    readonly routeRef: string;
  },
  idempotencyKey: string,
  itemKey: string,
  recordId: string,
) => ({ ...authority, occurrenceId: customerOccurrenceId(idempotencyKey, itemKey), recordId });

/** The two synthetic examples from issue #2282. */
export const reportedPerson = {
  customerId: 'test-person-1',
  firstName: 'Jana',
  kind: 'PERSON',
  lastName: 'Testova',
} as const;
export const reportedOrganization = {
  businessName: 'Testovaci firma s.r.o.',
  customerId: 'test-org-1',
  kind: 'ORGANIZATION',
} as const;
