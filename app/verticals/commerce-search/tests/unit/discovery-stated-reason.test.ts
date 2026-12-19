import { CatalogSearchGrantedTextSchema } from '@app/catalog-selection-contracts/catalog-search-member';
import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import type { CoreSearchStructuredHit } from '@app/core-runtime/search/structured/contracts';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { discoveryFieldRole } from '../../src/configuration/policy/profile.ts';
import { discoveryTextFactSource } from '../../src/projection/document/evidence.ts';
import { publicReasons } from '../../src/query/listing.ts';

/*
 * A shop's tier order ranks; it never changes the reason a shopper is shown. Core states a title
 * equal to the query whatever tier ranked it, and the storefront shows it as the exact title.
 */

const id = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const field = { kind: 'PRODUCT_TITLE' } as const;
const role = discoveryFieldRole(field);
const ref = Schema.decodeUnknownSync(CoreSearchResourceRefSchema)({
  moduleId: 'commerce.catalog',
  resourceId: id('4'),
  resourceType: 'commerce.catalog.product',
  tenantId: id('a'),
});
const { locale, revision, text, uses } = Schema.decodeUnknownSync(CatalogSearchGrantedTextSchema)({
  locale: 'en',
  revision: 1,
  text: 'Table',
  uses: ['DISPLAY', 'MATCH'],
});
const source = discoveryTextFactSource({ field: field.kind, grants: [uses], locale, owner: ref, revision });
const occurrence = {
  ...source,
  members: { from: 0, to: 0 },
  target: { from: 0, kind: 'field', level: 'product', role, to: 1, value: 0 },
} as const;
/** A title hit as Core returns it when the shop ranks `direct` above `exact_title`. */
const rankedDirect: CoreSearchStructuredHit = {
  codeMatches: [],
  document: { archived: false, facets: [], metadata: [], ref, sourceRevision: 'c'.repeat(64), title: text },
  key: { rowId: id('7') },
  matchedMembers: [],
  pinned: false,
  protected: false,
  slots: [{ mechanism: 'direct', occurrences: [{ kind: 'unique', occurrence }], roles: [role] }],
  tier: 'direct',
};

describe('the shown match reason under a reordered tier order', () => {
  it('shows a title equal to the query as the exact title though the order ranked it as direct', () => {
    expect(publicReasons({ ...rankedDirect, exactTitle: true }, ['slot-0'])).toEqual({
      reasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'exact_title' }],
      undisclosed: false,
    });
    // The same match without an equal title stays a whole-word match.
    expect(publicReasons(rankedDirect, ['slot-0'])).toEqual({
      reasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' }],
      undisclosed: false,
    });
  });
});
