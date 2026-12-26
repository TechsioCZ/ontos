import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';
import { ListingGroupsRequestSchema, ListingGroupsResponseSchema } from '../../shared/apis/listing-groups.ts';
import { ManageListingGroupPayloadSchema } from '../../shared/domain/listing-group-contract.ts';
import { decideListingGroup } from '../../shared/domain/listing-group.ts';
import { listingPaths } from '../../src/persistence/listing-group-reads.ts';

const member = (memberId: string) => ({
  imageAssignmentIds: [],
  memberId,
  productId: randomUUID(),
  variantId: randomUUID(),
});
const first = member('first');
const second = member('second');
const localized = [{ locale: 'cs', name: 'Šrouby', slug: 'srouby' }];
const facts = { categoryIds: [randomUUID()], groupId: 'screws', localized, members: [first, second] };
const current = { ...facts, retired: false, revision: 1 };
const basis = { groupId: facts.groupId, reason: 'Curated listing' };
const create = { ...basis, ...facts, expectedRevision: 0, operation: 'CREATE' } as const;
const change = { ...basis, ...facts, expectedRevision: 1, operation: 'CHANGE' } as const;

it('keeps exact selections in editorial order and does not advance the revision on a rerun', () => {
  expect(decideListingGroup(undefined, create)).toEqual({ changed: true, group: current });
  expect(decideListingGroup(current, structuredClone(change))).toEqual({ changed: false, group: current });
  const members = [second, first];
  expect(decideListingGroup(current, { ...basis, expectedRevision: 1, members, operation: 'SET_MEMBERS' })).toEqual({
    changed: true,
    group: { ...current, members, revision: 2 },
  });
  expect(decideListingGroup(current, { ...change, expectedRevision: 2 })).toMatchObject({
    code: 'listing_group_revision_conflict',
  });
  expect(decideListingGroup(undefined, change)).toMatchObject({ code: 'listing_group_not_found' });
});

it('releases members but retains retired identity and slug', () => {
  const retired = { ...current, categoryIds: [], members: [], retired: true, revision: 2 };
  expect(decideListingGroup(current, { ...basis, expectedRevision: 1, operation: 'RETIRE' })).toEqual({
    changed: true,
    group: retired,
  });
  expect(decideListingGroup(retired, { ...change, expectedRevision: 2 })).toMatchObject({
    code: 'listing_group_conflict',
  });
});

it('rejects duplicate selections, duplicate public keys, path slugs and oversized batches', () => {
  const accepts = Schema.is(ManageListingGroupPayloadSchema);
  expect(accepts(create)).toBe(true);
  expect(accepts({ ...create, members: [first, { ...second, variantId: first.variantId }] })).toBe(false);
  expect(accepts({ ...create, members: [first, { ...second, memberId: first.memberId }] })).toBe(false);
  expect(accepts({ ...create, localized: [...localized, ...localized] })).toBe(false);
  expect(accepts({ ...create, localized: [{ locale: 'cs', name: 'Šrouby', slug: '/product/38033' }] })).toBe(false);
  const members = Array.from({ length: 401 }, (_, index) => member(String(index)));
  expect(accepts({ ...create, members })).toBe(false);
  expect(accepts({ ...create, members: members.slice(0, 400) })).toBe(true);
  expect(Schema.is(ListingGroupsRequestSchema)({ limit: 25, locale: 'cs', operation: 'PAGE' })).toBe(false);
  expect(
    Schema.is(ListingGroupsResponseSchema)({ branches: [], groups: [{ ...current, ...localized[0], members: [] }] }),
  ).toBe(false);
});

it('withholds entire paths with a missing DISPLAY grant or a cycle', () => {
  const paths = listingPaths([
    { categoryId: 'root', name: 'Root' },
    { categoryId: 'child', name: 'Child', parentId: 'root' },
    { categoryId: 'broken', name: 'Broken', parentId: 'missing' },
    { categoryId: 'loop', name: 'Loop', parentId: 'loop' },
  ]);
  expect([...paths]).toEqual([
    ['root', ['root']],
    ['child', ['child', 'root']],
  ]);
});
