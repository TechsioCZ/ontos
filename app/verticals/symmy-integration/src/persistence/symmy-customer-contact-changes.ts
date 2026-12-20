import { SourceContactPointSchema } from '@app/party-registry/apis/source-contact-points';
import type { SourceContactPointItem } from '@app/party-registry/apis/source-contact-points';
import { normalizeContactPointInput } from '@app/party-registry/domain/contact-point';
import { Array as EffectArray, Option, Schema } from 'effect';

import {
  symmyCustomerContactRecordId,
  symmyCustomerContactRecordPrefix,
  SymmyCustomerContactSchema,
} from '../../shared/domain/symmy-customer-batch.ts';
import type { SymmyCustomerContact } from '../../shared/domain/symmy-customer-batch.ts';

const heldContact = SourceContactPointSchema;
const contactInput = SymmyCustomerContactSchema;
const childRecordId = SourceContactPointSchema.fields.recordId;
/** What one row contact, or one contact the source holds and the row no longer states, needs in Party. */
const SymmyContactChangeSchema = Schema.Union([
  Schema.TaggedStruct('Add', { contact: contactInput, recordId: childRecordId }),
  Schema.TaggedStruct('Update', { contact: contactInput, held: heldContact }),
  Schema.TaggedStruct('End', { held: heldContact }),
  Schema.TaggedStruct('Duplicate', { recordId: childRecordId }),
]);
export type SymmyContactChange = typeof SymmyContactChangeSchema.Type;

const normalize = Option.liftThrowable(normalizeContactPointInput);

/** The number or mailbox itself, whatever it is used for. A value Party cannot normalize is compared as written. */
const contactIdentity = (contact: SymmyCustomerContact): string =>
  Option.match(normalize(contact), {
    onNone: () => `${contact.type}:${contact.value.trim()}`,
    onSome: (normalized) =>
      normalized.type === 'ADDRESS'
        ? `${contact.type}:${contact.value.trim()}`
        : `${contact.type}:${normalized.lookupValue}:${normalized.type === 'PHONE' ? (normalized.extension ?? '') : ''}`,
  });

const heldIdentity = ({ value }: SourceContactPointItem): string =>
  value.type === 'ADDRESS'
    ? value.type
    : `${value.type}:${value.lookupValue}:${value.type === 'PHONE' ? (value.extension ?? '') : ''}`;

const usageOf = (contact: SymmyCustomerContact) => (contact.type === 'PHONE' ? contact.usage : undefined);

/** Whether Party already holds exactly what the row states. */
const unchanged = (contact: SymmyCustomerContact, held: SourceContactPointItem): boolean => {
  const { value } = held;
  if (value.type === 'ADDRESS' || contactIdentity(contact) !== heldIdentity(held)) {
    return false;
  }
  if (value.displayValue !== contact.value.trim() || value.preferred !== contact.preferred) {
    return false;
  }
  return (
    value.type !== 'PHONE' ||
    contact.type !== 'PHONE' ||
    (value.usage === contact.usage &&
      (contact.countryCode === undefined || value.countryCode === contact.countryCode.toUpperCase()))
  );
};

/** One phone number sent under several usages is one contact: a mobile before a landline before a fax. */
const usageRank = { FAX: 2, LANDLINE: 1, MOBILE: 0 } as const;
const rank = (contact: SymmyCustomerContact): number => {
  const usage = usageOf(contact);
  return usage === undefined ? Object.keys(usageRank).length : usageRank[usage];
};

interface Pairing {
  readonly desired: readonly SymmyCustomerContact[];
  readonly held: readonly SourceContactPointItem[];
  readonly pairs: readonly { readonly contact: SymmyCustomerContact; readonly held: SourceContactPointItem }[];
}

/** Pairs each still unpaired row contact with the first unpaired held one that matches it. */
const pairBy = (
  pairing: Pairing,
  matches: (contact: SymmyCustomerContact, held: SourceContactPointItem) => boolean,
): Pairing => {
  const desired: SymmyCustomerContact[] = [];
  const pairs = [...pairing.pairs];
  let { held } = pairing;
  for (const contact of pairing.desired) {
    const found = held.find((candidate) => matches(contact, candidate));
    if (found === undefined) {
      desired.push(contact);
    } else {
      held = held.filter((candidate) => candidate !== found);
      pairs.push({ contact, held: found });
    }
  }
  return { desired, held, pairs };
};

/**
 * The difference between the row's contacts and the current contacts this customer's records added. A contact keeps
 * its record when its value stays; otherwise it takes over the record of the same kind and usage, then of the same
 * kind. Contacts other records or other writers added are never touched.
 */
export const symmyContactChanges = (input: {
  readonly contacts: readonly SymmyCustomerContact[];
  readonly customerDigest: string;
  readonly held: readonly SourceContactPointItem[];
}): readonly SymmyContactChange[] => {
  const { contacts, customerDigest } = input;
  const prefix = symmyCustomerContactRecordPrefix(customerDigest);
  const mine = input.held.filter(({ kind, recordId }) => kind !== 'ADDRESS' && recordId.startsWith(prefix));
  const kept = contacts.filter(
    (contact, position) =>
      !contacts.some(
        (other, otherPosition) =>
          contactIdentity(other) === contactIdentity(contact) &&
          (rank(other) < rank(contact) || (rank(other) === rank(contact) && otherPosition < position)),
      ),
  );
  const written = new Set(kept);
  const byValue = pairBy(
    { desired: kept, held: mine, pairs: [] },
    (contact, held) => contactIdentity(contact) === heldIdentity(held),
  );
  const bySlot = pairBy(byValue, (contact, held) =>
    held.recordId.startsWith(`${prefix}${contact.type}:${usageOf(contact) ?? 'ANY'}:`),
  );
  const byKind = pairBy(bySlot, (contact, held) => contact.type === held.kind);

  const used = new Set(mine.map(({ recordId }) => recordId));
  const takeRecordId = (contact: SymmyCustomerContact): string => {
    const slot = { type: contact.type, usage: usageOf(contact) };
    const free = EffectArray.findFirst(
      EffectArray.makeBy(used.size + 1, (ordinal) => symmyCustomerContactRecordId(customerDigest, slot, ordinal)),
      (candidate) => !used.has(candidate),
    );
    const recordId = Option.getOrElse(free, () => symmyCustomerContactRecordId(customerDigest, slot, used.size));
    used.add(recordId);
    return recordId;
  };

  return [
    ...byKind.pairs.flatMap(({ contact, held }): SymmyContactChange[] =>
      unchanged(contact, held) ? [] : [{ _tag: 'Update', contact, held }],
    ),
    ...byKind.held.map((held): SymmyContactChange => ({ _tag: 'End', held })),
    ...byKind.desired.map((contact): SymmyContactChange => ({ _tag: 'Add', contact, recordId: takeRecordId(contact) })),
    ...contacts.flatMap((contact): SymmyContactChange[] =>
      written.has(contact) ? [] : [{ _tag: 'Duplicate', recordId: takeRecordId(contact) }],
    ),
  ];
};
