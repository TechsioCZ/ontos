import { describe, expect, it } from 'effect-rstest';

import {
  ConsumerAlternatesSchema,
  ConsumerInventoryPageSchema,
  ConsumerLookupResultSchema,
} from '@app/storefront-url-contracts/consumer';
import { Option, Schema } from 'effect';

const tenantId = '0198c000-0000-7000-8000-000000000001';
const application = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId,
};
const ref = (resourceType: string, resourceId: string, tenant = tenantId) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId: tenant,
});
const product = ref('commerce.catalog.product', '0198c000-0000-7000-8000-000000000002');
const variant = ref('commerce.catalog.variant', '0198c000-0000-7000-8000-000000000004');
const canonical = 'https://shop.example.test/cs/produkty/zidle';

const resolved = {
  application,
  canonical,
  channel: 'B2C',
  kind: 'CANONICAL',
  language: 'cs-CZ',
  outcome: 'RESOLVED',
  purpose: 'SEARCH',
  revision: 3,
  target: { kind: 'PRODUCT', productRef: product },
  url: canonical,
};
const noCursorOf = ({ cursor: _cursor, ...rest }: { readonly cursor: string }) => rest;
type Sample = typeof Schema.Unknown.Type;
const decodes = (schema: Schema.Decoder<Sample>, input: Sample) =>
  Option.isSome(Schema.decodeUnknownOption(schema)(input));

describe('a link', () => {
  it('is a canonical link only when the URL is the canonical and selects nothing', () => {
    expect(decodes(ConsumerLookupResultSchema, resolved)).toBe(true);
    expect(decodes(ConsumerLookupResultSchema, { ...resolved, url: `${canonical}?variant=x` })).toBe(false);
    expect(
      decodes(ConsumerLookupResultSchema, { ...resolved, selection: { kind: 'EXACT_VARIANT', variantRef: variant } }),
    ).toBe(false);
  });

  it('is an exact deep link only for a Product, with the Variant it names and the Product canonical beside it', () => {
    const deep = {
      ...resolved,
      kind: 'DEEP_LINK',
      selection: { kind: 'EXACT_VARIANT', variantRef: variant },
      url: `${canonical}?variant=${variant.resourceId}`,
    };
    expect(decodes(ConsumerLookupResultSchema, deep)).toBe(true);
    const { selection: _selection, ...unselected } = deep;
    expect(decodes(ConsumerLookupResultSchema, unselected)).toBe(false);
    expect(decodes(ConsumerLookupResultSchema, { ...deep, url: canonical })).toBe(false);
    expect(decodes(ConsumerLookupResultSchema, { ...deep, navigationHint: 'APPLIED' })).toBe(false);
    expect(
      decodes(ConsumerLookupResultSchema, {
        ...deep,
        selection: {
          kind: 'EXACT_VARIANT',
          variantRef: ref('commerce.catalog.variant', variant.resourceId, '0198c000-0000-7000-8000-0000000000ff'),
        },
      }),
    ).toBe(false);
  });

  it('is never of another application than the one it answers for', () => {
    const foreign = ref('commerce.catalog.product', product.resourceId, '0198c000-0000-7000-8000-0000000000ff');
    expect(decodes(ConsumerLookupResultSchema, { ...resolved, target: { kind: 'PRODUCT', productRef: foreign } })).toBe(
      false,
    );
  });

  it('takes a Navigation Hint only on a Product', () => {
    expect(decodes(ConsumerLookupResultSchema, { ...resolved, navigationHint: 'NOT_APPLIED' })).toBe(true);
    expect(
      decodes(ConsumerLookupResultSchema, {
        ...resolved,
        navigationHint: 'APPLIED',
        target: { kind: 'HOMEPAGE' },
      }),
    ).toBe(false);
  });

  it('lists a language once and is complete exactly when no language is unverified', () => {
    const alternate = { language: 'en-GB', revision: 2, url: 'https://shop.example.test/en/products/chair' };
    expect(decodes(ConsumerAlternatesSchema, { alternates: [alternate], complete: true, unverified: [] })).toBe(true);
    expect(decodes(ConsumerAlternatesSchema, { alternates: [alternate], complete: false, unverified: ['de-DE'] })).toBe(
      true,
    );
    expect(decodes(ConsumerAlternatesSchema, { alternates: [alternate], complete: true, unverified: ['de-DE'] })).toBe(
      false,
    );
    expect(decodes(ConsumerAlternatesSchema, { alternates: [], complete: false, unverified: [] })).toBe(false);
    expect(
      decodes(ConsumerAlternatesSchema, { alternates: [alternate, alternate], complete: true, unverified: [] }),
    ).toBe(false);
    expect(decodes(ConsumerAlternatesSchema, { alternates: [alternate], complete: false, unverified: ['en-GB'] })).toBe(
      false,
    );
  });
});

describe('an answer that is not a link', () => {
  const unresolved = {
    application,
    channel: 'B2C',
    language: 'cs-CZ',
    outcome: 'NOT_RESOLVED',
    purpose: 'SEARCH',
    reason: 'NOT_FOUND',
  };

  it('cannot carry a link, a canonical, a revision or a target, whatever it is sent with', () => {
    const decoded = Schema.decodeUnknownSync(ConsumerLookupResultSchema)({
      ...unresolved,
      canonical,
      revision: 3,
      target: { kind: 'PRODUCT', productRef: product },
      url: canonical,
    });
    expect(Object.keys(decoded).toSorted()).toEqual([
      'application',
      'channel',
      'language',
      'outcome',
      'purpose',
      'reason',
    ]);
  });

  it('keeps an unreachable owner, an undecided owner and a missing capability apart from a missing target', () => {
    const reasons = ['OWNER_UNAVAILABLE', 'INDETERMINATE', 'NOT_FOUND', 'NO_SELECTION', 'SELECTED_WITHDRAWN'];
    for (const reason of reasons) {
      expect(decodes(ConsumerLookupResultSchema, { ...unresolved, reason }), reason).toBe(true);
    }
    expect(decodes(ConsumerLookupResultSchema, { ...unresolved, reason: 'UNSUPPORTED_TARGET' })).toBe(false);
    expect(
      decodes(ConsumerLookupResultSchema, {
        ...unresolved,
        capability: 'SCOPED_CONTENT',
        reason: 'UNSUPPORTED_TARGET',
      }),
    ).toBe(true);
    expect(decodes(ConsumerLookupResultSchema, { ...unresolved, reason: 'GONE_FOR_GOOD' })).toBe(false);
  });
});

describe('an inventory page', () => {
  const evidence = {
    observedAt: '2026-12-11T12:00:00.000Z',
    ownerRevision: 'address-change-log:12',
    scope: {
      kind: 'EXACT_PREDICATE',
      predicateRef: 'registry-inventory?host=shop.example.test&language=cs-CZ&pathPrefix=/cs',
    },
  };
  const page = {
    application,
    completeness: { status: 'INCOMPLETE' },
    cursor: 'abc',
    entries: [],
    firstChangePosition: 12,
    firstPage: true,
    purpose: 'SEARCH',
    scope: { host: 'shop.example.test', language: 'cs-CZ', pathPrefix: '/cs' },
    use: 'ADDRESS_FACTS',
  };

  it('has a cursor exactly when it is not the end, and only the end is complete', () => {
    expect(decodes(ConsumerInventoryPageSchema, page)).toBe(true);
    const { cursor: _cursor, ...noCursor } = page;
    expect(decodes(ConsumerInventoryPageSchema, noCursor)).toBe(false);
    const end = { ...noCursor, completeness: { evidence, status: 'COMPLETE' } };
    expect(decodes(ConsumerInventoryPageSchema, end)).toBe(true);
    expect(decodes(ConsumerInventoryPageSchema, { ...end, cursor: 'abc' })).toBe(false);
  });

  it('states completeness only with the owner evidence and never without it', () => {
    expect(decodes(ConsumerInventoryPageSchema, { ...noCursorOf(page), completeness: { status: 'COMPLETE' } })).toBe(
      false,
    );
  });

  it('holds facts of its own application only', () => {
    const foreign = ref('commerce.catalog.product', product.resourceId, '0198c000-0000-7000-8000-0000000000ff');
    const fact = {
      createdRevision: 1,
      host: 'shop.example.test',
      language: 'cs-CZ',
      path: '/cs/produkty/zidle',
      state: 'CANONICAL',
      target: { kind: 'PRODUCT', productRef: foreign },
    };
    expect(decodes(ConsumerInventoryPageSchema, { ...page, entries: [fact] })).toBe(false);
  });
});
