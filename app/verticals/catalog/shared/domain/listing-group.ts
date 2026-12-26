import { Equal, Schema } from 'effect';
import type { ListingGroup, ManageListingGroupPayload } from './listing-group-contract.ts';

export class ListingGroupRejected extends Schema.TaggedError<ListingGroupRejected>()('ListingGroupRejected', {
  code: Schema.Literals([
    'listing_group_not_found',
    'listing_group_conflict',
    'listing_group_revision_conflict',
    'listing_group_reference_conflict',
  ]),
  reason: Schema.String,
}) {}
export const listingConflict = (code: ListingGroupRejected['code']) =>
  new ListingGroupRejected({ code, reason: 'Listing group does not match the current Catalog state' });

/** The group owns order and public keys only. Retirement releases all active references but never its identity. */
export const decideListingGroup = (current: ListingGroup | undefined, input: ManageListingGroupPayload) => {
  if (current === undefined && input.operation !== 'CREATE') {
    return listingConflict('listing_group_not_found');
  }
  if (current?.retired === true || (current !== undefined && current.groupId !== input.groupId)) {
    return listingConflict('listing_group_conflict');
  }
  if ((current?.revision ?? 0) !== input.expectedRevision) {
    return listingConflict('listing_group_revision_conflict');
  }
  const facts = input.operation === 'RETIRE' || input.operation === 'SET_MEMBERS' ? current : input;
  if (facts === undefined) {
    return listingConflict('listing_group_not_found');
  }
  const retired = input.operation === 'RETIRE';
  const group: ListingGroup = {
    categoryIds: retired ? [] : facts.categoryIds,
    groupId: input.groupId,
    localized: facts.localized.toSorted((a, b) => a.locale.localeCompare(b.locale)),
    members: retired ? [] : input.members,
    retired,
    revision: input.expectedRevision + 1,
  };
  if (current !== undefined && Equal.equals({ ...group, revision: current.revision }, current)) {
    return { changed: false, group: current };
  }
  return { changed: true, group };
};
