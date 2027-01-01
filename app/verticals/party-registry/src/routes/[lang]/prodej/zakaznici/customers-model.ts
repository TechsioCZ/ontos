import { EmailContactPointInputSchema } from '../../../../../shared/domain/contact-point.ts';
import type {
  AddressPurposeAssignment,
  ContactPointInput,
  PartyContactPoint,
} from '../../../../../shared/domain/contact-point.ts';
import { foldSearchText } from '@app/admin-ui';
import { DateTime, Option, Schema } from 'effect';

import type { CustomerListItem } from '../../../../../shared/apis/customer-list.ts';
import type { PartyContactPointsResponse } from '../../../../../shared/apis/party-contact-points.ts';
import type { PartyDetailResponse } from '../../../../../shared/apis/party-detail.ts';
import type { PartyOfficialIdentifierHistoryResponse } from '../../../../../shared/apis/party-official-identifier-history.ts';
import type { AresSubjectEvidence } from '../../../../../shared/domain/ares-evidence.ts';
import type { OfficialIdentifierAssertion } from '../../../../../shared/domain/identifier-contracts.ts';
import { isValidCzechIco } from '../../../../../shared/domain/identifier-contracts.ts';

/** The Party as its detail read answers it; the names are absent without the Party identity capability. */
export type CustomerParty = PartyDetailResponse['party'];
/** A contact point as the read answers it; the value is absent without the contact-value capability. */
export type CustomerContactPointRead = PartyContactPointsResponse['items'][number];
/** An identifier as the read answers it; the value is absent without the identifier-value capability. */
export type CustomerIdentifierRead = PartyOfficialIdentifierHistoryResponse['items'][number];

/** Only a contact whose value this reader received can be shown or edited; a withheld value is never guessed. */
const visibleContact = (contact: CustomerContactPointRead): readonly PartyContactPoint[] => {
  const { value, ...rest } = contact;
  return value === undefined ? [] : [{ ...rest, value }];
};

/** Only an identifier whose value this reader received can be shown or edited. */
const visibleIdentifier = (identifier: CustomerIdentifierRead): readonly OfficialIdentifierAssertion[] => {
  const { normalizedValue, ...rest } = identifier;
  return normalizedValue === undefined ? [] : [{ ...rest, normalizedValue }];
};

const DAY_MS = 86_400_000;
const NEW_CUSTOMER_WINDOW_MS = 30 * DAY_MS;

const epochMillisOf = (iso: string): Option.Option<number> =>
  Option.map(DateTime.make(iso), (value) => DateTime.toEpochMillis(value));

/** Missing or empty text renders as an em dash. */
export const orDash = (value: string | null): string => (value === null || value.length === 0 ? '—' : value);

/** Czech alphabetical order, so diacritics sort as Czech letters (č after c, š after s). */
export const czechCollator = new Intl.Collator('cs-CZ');

/** Reason stored on every party archived from the bulk-edit dialog. */
export const bulkArchiveReason = 'Hromadná archivace ze seznamu zákazníků';

export interface CustomerStats {
  readonly archived: number;
  readonly newLast30Days: number;
  readonly total: number;
  readonly withEmail: number;
}

/**
 * Total, new, e-mail and archived counts. The total counts every listed customer, archived included, so the tiles
 * describe the whole register whatever the table filter shows. New and e-mail counts stay active only.
 */
export const computeCustomerStats = (items: readonly CustomerListItem[], nowMillis: number): CustomerStats => {
  const active = items.filter((item) => item.status === 'ACTIVE');
  const threshold = nowMillis - NEW_CUSTOMER_WINDOW_MS;
  return {
    archived: items.length - active.length,
    newLast30Days: active.filter((item) =>
      Option.match(epochMillisOf(item.createdAt), {
        onNone: () => false,
        onSome: (created) => created >= threshold,
      }),
    ).length,
    total: items.length,
    withEmail: active.filter((item) => item.email !== null && item.email.length > 0).length,
  };
};

const PHONE_QUERY = /^[\d\s()+./-]+$/u;
const NON_DIGITS = /\D/gu;

/** Digits of a phone number without the Czech country prefix, so `777 642 318` finds `+420 777 642 318`. */
const phoneDigits = (value: string): string => value.replaceAll(NON_DIGITS, '').replace(/^(?:00)?420(?=\d{9}$)/u, '');

/**
 * Search covers name, IČO, DIČ, e-mail, city and phone. Case and diacritics are folded on both sides, so `dvorak`
 * finds `Dvořák` and `usti` finds `Ústí`. A query made of digits (spaces, `+`, `-` and brackets allowed) also matches
 * phone numbers by their digits, whichever way they are grouped or prefixed.
 */
export const matchesCustomerSearch = (item: CustomerListItem, query: string): boolean => {
  const trimmed = query.trim();
  const needle = foldSearchText(trimmed);
  if (needle.length === 0) {
    return true;
  }
  if (
    [item.displayName, item.companyId, item.vatId, item.email, item.city, item.phone].some(
      (field) => field !== null && foldSearchText(field).includes(needle),
    )
  ) {
    return true;
  }
  const digits = PHONE_QUERY.test(trimmed) ? phoneDigits(trimmed) : '';
  return digits.length >= 3 && item.phone !== null && phoneDigits(item.phone).includes(digits);
};

const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/u;

const csvCell = (value: string): string => {
  const guarded = CSV_FORMULA_PREFIX.test(value) ? `'${value}` : value;
  return `"${guarded.replaceAll('"', '""')}"`;
};

/** Semicolon-separated CSV with a UTF-8 BOM so Czech spreadsheet apps read diacritics correctly. */
export const buildCustomersCsv = (header: readonly string[], rows: readonly (readonly string[])[]): string =>
  `﻿${[header, ...rows].map((row) => row.map(csvCell).join(';')).join('\r\n')}`;

export interface AresPrefill {
  city?: string;
  name?: string;
  postalCode?: string;
  street?: string;
  vatId?: string;
}

const textOf = (value: Option.Option<string>): string | undefined => Option.getOrUndefined(value);

/** Czech postal codes are written as `170 00`; ARES returns five bare digits. */
export const formatPostalCode = (value: string): string =>
  /^\d{5}$/u.test(value) ? `${value.slice(0, 3)} ${value.slice(3)}` : value;

/** Name key for duplicate checks: whitespace collapsed and case folded the way Czech text compares. */
export const normalizedCustomerName = (value: string): string =>
  value.trim().replaceAll(/\s+/gu, ' ').toLocaleLowerCase('cs-CZ');

/** Maps an ARES subject onto the create form. Missing provider fields stay undefined. */
export const prefillFromAres = (evidence: AresSubjectEvidence): AresPrefill => {
  const address = Option.getOrUndefined(evidence.subject.registeredAddress);
  const prefill: AresPrefill = {};
  const name = textOf(evidence.subject.businessName);
  const vatId = Option.getOrUndefined(evidence.subject.dic);
  if (name !== undefined) {
    prefill.name = name;
  }
  if (vatId !== undefined) {
    prefill.vatId = vatId;
  }
  if (address !== undefined) {
    const city = textOf(address.municipality);
    const postalCode = textOf(address.postalCode);
    const streetName = textOf(address.street) ?? city;
    const houseNumber = [textOf(address.buildingNumber), textOf(address.orientationNumber)]
      .filter((part): part is string => part !== undefined)
      .join('/');
    const street = [streetName, houseNumber].filter((part): part is string => part !== undefined && part.length > 0);
    if (street.length > 0) {
      prefill.street = street.join(' ');
    }
    if (city !== undefined) {
      prefill.city = city;
    }
    if (postalCode !== undefined) {
      prefill.postalCode = formatPostalCode(postalCode);
    }
  }
  return prefill;
};

/**
 * Longest name the create form accepts. A customer without an IČO uses its name as the subject key, and the
 * owner caps subject keys at 200 characters.
 */
export const customerNameMaxLength = 200;

export const CreateValidationKeySchema = Schema.Literals([
  'addressIncomplete',
  'emailInvalid',
  'icoChecksum',
  'icoInvalid',
  'nameRequired',
  'vatIdInvalid',
]);
export type CreateValidationKey = typeof CreateValidationKeySchema.Type;

/** The translation key of a failed create-form check: the form shows it under the field it names. */
const createValidationMessage = (key: CreateValidationKey) => `party-registry.pages.customers.create.validation.${key}`;

const filled = (value: string) => value.trim().length > 0;

const CreateNameSchema = Schema.String.check(
  Schema.makeFilter((name: string) => filled(name) || createValidationMessage('nameRequired')),
);

const CreateIcoSchema = Schema.String.check(
  Schema.makeFilter((value: string) => {
    const ico = value.trim();
    if (ico.length === 0) {
      return true;
    }
    if (!/^\d{8}$/u.test(ico)) {
      return createValidationMessage('icoInvalid');
    }
    // The owner rejects a bad mod-11 checksum with a generic error, so the form names the field first.
    return isValidCzechIco(ico) || createValidationMessage('icoChecksum');
  }),
);

const CreateVatIdSchema = Schema.String.check(
  Schema.makeFilter((value: string) => {
    const vatId = value.trim().toUpperCase();
    return vatId.length === 0 || /^CZ\d{8,10}$/u.test(vatId) || createValidationMessage('vatIdInvalid');
  }),
);

const CreateEmailSchema = Schema.String.check(
  Schema.makeFilter((value: string) => {
    const email = value.trim();
    return (
      email.length === 0 || /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u.test(email) || createValidationMessage('emailInvalid')
    );
  }),
);

const createAddressFields = ['street', 'city', 'postalCode'] as const;

/**
 * The create form: every field is text, and each check names the field it fails with its translation key. The owner
 * (domain rule and database check) keeps an address only with two parts and the client drops a lone one, so a lone
 * part fails on its own field.
 */
export const CreateDraftSchema = Schema.Struct({
  city: Schema.String,
  email: CreateEmailSchema,
  ico: CreateIcoSchema,
  name: CreateNameSchema,
  phone: Schema.String,
  postalCode: Schema.String,
  street: Schema.String,
  vatId: CreateVatIdSchema,
}).check(
  Schema.makeFilter((draft) => {
    const parts = createAddressFields.filter((field) => filled(draft[field]));
    const [only] = parts;
    return parts.length === 1 && only !== undefined
      ? { issue: createValidationMessage('addressIncomplete'), path: [only] }
      : undefined;
  }),
);
export type CreateDraft = typeof CreateDraftSchema.Type;

/** Explicit fields for contact editing; structured addresses never pass through a display string. */
export type CustomerContactFields = Readonly<Record<string, string>>;
export const customerContactFields = (contact: PartyContactPoint) => {
  if (contact.value.type === 'ADDRESS') {
    return Object.fromEntries(Object.entries(contact.value.address).map(([key, value]) => [key, value ?? '']));
  }
  return { value: contact.value.displayValue };
};

interface CustomerPhoneInput {
  countryCode?: string;
  extension?: string;
  preferred: boolean;
  type: 'PHONE';
  value: string;
}

const customerPhoneInput = (
  values: CustomerContactFields,
  existing: PartyContactPoint | undefined,
): ContactPointInput => {
  const input: CustomerPhoneInput = {
    preferred: existing?.value.type === 'PHONE' ? existing.value.preferred : false,
    type: 'PHONE',
    value: values['value'] ?? '',
  };
  const countryCode = existing?.value.type === 'PHONE' ? existing.value.countryCode : null;
  if (countryCode !== null) {
    input.countryCode = countryCode;
  } else if (!input.value.trim().startsWith('+')) {
    input.countryCode = 'CZ';
  }
  if (existing?.value.type === 'PHONE' && existing.value.extension !== null) {
    input.extension = existing.value.extension;
  }
  return input;
};

export const customerContactInput = (
  type: 'EMAIL' | 'PHONE' | 'ADDRESS',
  values: CustomerContactFields,
  existing?: PartyContactPoint,
): ContactPointInput => {
  if (type === 'EMAIL') {
    const stored = existing?.value.type === 'EMAIL' ? existing.value : undefined;
    const input = { preferred: stored?.preferred ?? false, type, value: values['value'] ?? '' };
    return stored?.usage === undefined ? input : { ...input, usage: stored.usage };
  }
  if (type === 'PHONE') {
    return customerPhoneInput(values, existing);
  }
  const purposes: AddressPurposeAssignment[] = [];
  if (existing?.value.type === 'ADDRESS') {
    for (const purpose of existing.value.purposes) {
      if (purpose.current) {
        if (purpose.registryContext === undefined) {
          purposes.push({ preferred: purpose.preferred, purpose: purpose.purpose });
        } else {
          purposes.push({
            preferred: purpose.preferred,
            purpose: purpose.purpose,
            registryContext: purpose.registryContext,
          });
        }
      }
    }
  } else {
    purposes.push({ preferred: false, purpose: 'CORRESPONDENCE' });
  }
  return {
    address: {
      countryCode: values['countryCode'] ?? 'CZ',
      ...Object.fromEntries(
        Object.entries(values).filter(([key, value]) => key !== 'countryCode' && value.trim() !== ''),
      ),
    },
    purposes,
    type,
  };
};

export const discardCustomerDraftKeys = (draft: Readonly<Record<string, string>>, keys: readonly string[]) => {
  const confirmed = new Set(keys);
  return Object.fromEntries(Object.entries(draft).filter(([key]) => !confirmed.has(key)));
};

export interface CustomerContactRow {
  readonly existing?: PartyContactPoint;
  readonly id: string;
  readonly type: 'EMAIL' | 'PHONE' | 'ADDRESS';
}
export const customerContactRows = (contacts: readonly CustomerContactPointRead[]): CustomerContactRow[] => {
  const rows: CustomerContactRow[] = contacts.flatMap((contact) =>
    contact.current
      ? visibleContact(contact).map((existing) => ({
          existing,
          id: existing.contactPointRef.resourceId,
          type: existing.value.type,
        }))
      : [],
  );
  for (const type of ['EMAIL', 'PHONE', 'ADDRESS'] as const) {
    rows.push({ id: `new-${type}`, type });
  }
  return rows;
};

export interface CustomerIdentifierRow {
  readonly existing?: OfficialIdentifierAssertion;
  readonly id: string;
  readonly type: 'ICO' | 'CZ_DIC';
}
export const customerIdentifierRows = (
  identifiers: readonly CustomerIdentifierRead[],
  now: string,
): CustomerIdentifierRow[] => {
  const current = identifiers.filter(
    (item) => item.state === 'ACTIVE' && item.validFrom <= now && (item.validTo === null || item.validTo > now),
  );
  // A current identifier with a withheld value still exists: it gets no editable row and no "add" row either.
  const rows: CustomerIdentifierRow[] = current.flatMap(visibleIdentifier).map((existing) => ({
    existing,
    id: existing.officialIdentifierRef.resourceId,
    type: existing.identifierType,
  }));
  for (const type of ['ICO', 'CZ_DIC'] as const) {
    if (!current.some((item) => item.identifierType === type)) {
      rows.push({ id: `new-${type}`, type });
    }
  }
  return rows;
};

export const customerIdentitySummary = (customer: CustomerListItem, party: CustomerParty | undefined) => {
  if (party === undefined) {
    return { name: customer.displayName ?? '', status: customer.status };
  }
  return {
    // A withheld Party name leaves the name this reader's own customer read returned.
    name:
      party.displayName === undefined ? (customer.displayName ?? '') : Option.getOrElse(party.displayName, () => ''),
    status: Option.isSome(party.archivedAt) ? 'ARCHIVED' : 'ACTIVE',
  };
};

export const emptyCustomerContactFields = (type: CustomerContactRow['type']): CustomerContactFields =>
  type === 'ADDRESS'
    ? { addressLine1: '', addressLine2: '', city: '', countryCode: 'CZ', postalCode: '', region: '' }
    : { value: '' };

export const customerContactRequiresAuthoritativeEdit = (existing: PartyContactPoint | undefined): boolean =>
  existing?.value.type === 'ADDRESS' &&
  existing.value.purposes.some((purpose) => purpose.current && purpose.purpose === 'REGISTERED');

export const customerContactEditable = (existing: PartyContactPoint | undefined, hasParty: boolean): boolean =>
  hasParty && !customerContactRequiresAuthoritativeEdit(existing);

/** The contact's heading: the e-mail for electronic documents is named apart from the main e-mail. */
export const customerContactTypeLabel = ({ existing, type }: CustomerContactRow): string =>
  `party-registry.pages.customers.detail.contactTypes.${
    existing?.value.type === 'EMAIL' && existing.value.usage === 'DOCUMENTS' ? 'EMAIL_DOCUMENTS' : type
  }`;

export const customerContactFieldLabel = (type: CustomerContactRow['type'], field: string): string => {
  if (type === 'ADDRESS') {
    return `party-registry.pages.customers.detail.address.${field}`;
  }
  return type === 'EMAIL'
    ? 'party-registry.pages.customers.detail.email'
    : 'party-registry.pages.customers.detail.phone';
};

export const relatedCustomerUrl = (
  language: string,
  path: string,
  customer: CustomerListItem,
  invoices: boolean,
): string => {
  const params = new URLSearchParams({ partyId: customer.partyId });
  if (invoices) {
    params.set('counterpartyId', customer.counterpartyId);
    params.set('tenantId', customer.counterpartyRef.tenantId);
  }
  return `/${language}${path}?${params.toString()}`;
};

export const customerHistoryRows = (
  contacts: readonly CustomerContactPointRead[],
  identifiers: readonly CustomerIdentifierRead[],
) => [
  ...identifiers.flatMap(visibleIdentifier).flatMap((item) =>
    item.state === 'ACTIVE'
      ? []
      : [
          {
            id: item.officialIdentifierRef.resourceId,
            label: item.normalizedValue,
            recordedAt: item.recordedAt,
            state: item.state,
          },
        ],
  ),
  ...contacts.flatMap(visibleContact).flatMap((item) =>
    item.current
      ? []
      : [
          {
            id: item.contactPointRef.resourceId,
            label: item.value.type === 'ADDRESS' ? orDash(item.value.address.city) : item.value.displayValue,
            recordedAt: DateTime.formatIso(item.recordedAt),
            state: item.state,
          },
        ],
  ),
];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u;

/** Whether two contact-point drafts say the same thing; every field is compared trimmed, so spacing alone is no change. */
export const sameContactFields = (left: CustomerContactFields, right: CustomerContactFields): boolean =>
  [...new Set([...Object.keys(left), ...Object.keys(right)])].every(
    (field) => (left[field] ?? '').trim() === (right[field] ?? '').trim(),
  );

/** What makes a contact-point draft unusable: the address line or the value is missing, or an e-mail is not one. */
export const contactFieldsInvalid = (type: CustomerContactRow['type'], value: CustomerContactFields): boolean => {
  if (type === 'ADDRESS') {
    return (value['addressLine1'] ?? '').trim() === '';
  }
  const text = (value['value'] ?? '').trim();
  return text === '' || (type === 'EMAIL' && !EMAIL_PATTERN.test(text));
};

/** Jen kontrola výběru na této stránce, nikoli rozhodnutí o přístupu k účtu. */
export const uniqueActiveEmailCount = (items: readonly Pick<CustomerListItem, 'email' | 'status'>[]): number => {
  const counts = new Map<string, number>();
  for (const item of items) {
    const email = item.email?.trim().toLowerCase();
    if (
      item.status === 'ACTIVE' &&
      email !== undefined &&
      Schema.is(EmailContactPointInputSchema.fields.value)(email)
    ) {
      counts.set(email, (counts.get(email) ?? 0) + 1);
    }
  }
  return [...counts.values()].filter((count) => count === 1).length;
};
