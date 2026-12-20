import { SavedAddressSourceBindingSchema } from '@app/commerce-customer-context-contracts/saved-address-source-bindings';
import type { SavedAddressSourceBinding } from '@app/commerce-customer-context-contracts/saved-address-source-bindings';
import { computeCanonicalValueHash } from '@app/core-runtime/access/enforcement';
import { Array as EffectArray, Option, Schema } from 'effect';

import {
  symmyCustomerAddressRecordId,
  symmyCustomerAddressRecordPrefix,
  SymmyCustomerAddressSchema,
} from '../../shared/domain/symmy-customer-batch.ts';
import type { SymmyCustomerAddress } from '../../shared/domain/symmy-customer-batch.ts';

const addressInput = SymmyCustomerAddressSchema;
const heldAddress = SavedAddressSourceBindingSchema;
const childRecordId = SavedAddressSourceBindingSchema.fields.recordId;
/** What one row address, or one address the source holds and the row no longer states, needs in Commerce. */
const SymmyAddressChangeSchema = Schema.Union([
  Schema.TaggedStruct('Add', {
    address: addressInput,
    /** The order of the removed binding this add revives: the new assertion has to be later. */
    after: Schema.optionalKey(Schema.Int),
    recordId: childRecordId,
  }),
  Schema.TaggedStruct('Update', { address: addressInput, held: heldAddress }),
  Schema.TaggedStruct('Remove', { held: heldAddress }),
  Schema.TaggedStruct('Duplicate', { recordId: childRecordId }),
]);
export type SymmyAddressChange = typeof SymmyAddressChangeSchema.Type;

/** Every fact of an address the source states, so two equal ones need no write. */
const content = (address: {
  readonly companyName?: string | undefined;
  readonly label?: string | undefined;
  readonly phone?: string | undefined;
  readonly postalAddress?: SymmyCustomerAddress['postalAddress'] | undefined;
  readonly purposes: readonly string[];
  readonly recipientName?: string | undefined;
}): string => {
  const { postalAddress } = address;
  return computeCanonicalValueHash([
    address.label ?? '',
    address.recipientName ?? '',
    address.companyName ?? '',
    address.phone ?? '',
    [...address.purposes].toSorted(),
    postalAddress?.addressLine1 ?? '',
    postalAddress?.addressLine2 ?? '',
    postalAddress?.city ?? '',
    postalAddress?.postalCode ?? '',
    postalAddress?.region ?? '',
    postalAddress?.countryCode ?? '',
  ]);
};

const samePurposes = (left: readonly string[], right: readonly string[]) =>
  [...left].toSorted().join(',') === [...right].toSorted().join(',');

interface Pairing {
  readonly desired: readonly SymmyCustomerAddress[];
  readonly held: readonly SavedAddressSourceBinding[];
  readonly pairs: readonly { readonly address: SymmyCustomerAddress; readonly held: SavedAddressSourceBinding }[];
}

/** Pairs each still unpaired row address with the first unpaired held one that matches it. */
const pairBy = (
  pairing: Pairing,
  matches: (address: SymmyCustomerAddress, held: SavedAddressSourceBinding) => boolean,
): Pairing => {
  const desired: SymmyCustomerAddress[] = [];
  const pairs = [...pairing.pairs];
  let { held } = pairing;
  for (const address of pairing.desired) {
    const found = held.find((candidate) => matches(address, candidate));
    if (found === undefined) {
      desired.push(address);
    } else {
      held = held.filter((candidate) => candidate !== found);
      pairs.push({ address, held: found });
    }
  }
  return { desired, held, pairs };
};

/** An update keeps the label it does not state, so only an address that keeps one can be updated in place. */
const keepsLabel = (address: SymmyCustomerAddress, held: SavedAddressSourceBinding) =>
  held.label === undefined || address.label !== undefined;

/**
 * The difference between the row's addresses and the saved addresses this customer's records hold on its profile.
 * Commerce keeps a label an update does not state, so an address that lost its label is removed and added again.
 */
export const symmyAddressChanges = (input: {
  readonly addresses: readonly SymmyCustomerAddress[];
  readonly customerDigest: string;
  readonly held: readonly SavedAddressSourceBinding[];
}): readonly SymmyAddressChange[] => {
  const { addresses, customerDigest } = input;
  const prefix = symmyCustomerAddressRecordPrefix(customerDigest);
  const mine = input.held.filter(({ recordId }) => recordId.startsWith(prefix));
  const active = mine.filter(({ lifecycle }) => lifecycle === 'ACTIVE');
  const kept = EffectArray.dedupeWith(addresses, (left, right) => content(left) === content(right));
  const written = new Set(kept);
  const equal = pairBy(
    { desired: kept, held: active, pairs: [] },
    (address, held) => held.originKind === 'COMMERCE_ONLY' && content(address) === content(held),
  );
  const byPurposes = pairBy(
    equal,
    (address, held) => keepsLabel(address, held) && samePurposes(address.purposes, held.purposes),
  );
  const rest = pairBy(byPurposes, keepsLabel);

  const used = new Set(active.map(({ recordId }) => recordId));
  const known = new Set(mine.map(({ recordId }) => recordId));
  const takeSlot = (address: SymmyCustomerAddress) => {
    const revived = mine.find(
      ({ lifecycle, purposes, recordId }) =>
        lifecycle === 'REMOVED' && !used.has(recordId) && samePurposes(purposes, address.purposes),
    );
    const free = EffectArray.findFirst(
      EffectArray.makeBy(known.size + used.size + 1, (ordinal) =>
        symmyCustomerAddressRecordId(customerDigest, address, ordinal),
      ),
      (candidate) => !used.has(candidate) && !known.has(candidate),
    );
    const recordId =
      revived?.recordId ??
      Option.getOrElse(free, () => symmyCustomerAddressRecordId(customerDigest, address, known.size + used.size));
    used.add(recordId);
    known.add(recordId);
    return revived === undefined ? { recordId } : { after: revived.sourceOrder, recordId };
  };

  return [
    ...rest.pairs.flatMap(({ address, held }): SymmyAddressChange[] =>
      held.originKind === 'COMMERCE_ONLY' && content(address) === content(held)
        ? []
        : [{ _tag: 'Update', address, held }],
    ),
    ...rest.held.map((held): SymmyAddressChange => ({ _tag: 'Remove', held })),
    ...rest.desired.map((address): SymmyAddressChange => ({ _tag: 'Add', address, ...takeSlot(address) })),
    ...addresses.flatMap((address): SymmyAddressChange[] =>
      written.has(address) ? [] : [{ _tag: 'Duplicate', recordId: takeSlot(address).recordId }],
    ),
  ];
};
