import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { readStorefrontEndpoints } from '../../src/annotations.ts';
import {
  SearchChannelApi,
  StorefrontProductSearchRequestSchema,
  StorefrontProductSearchRetailSchema,
  StorefrontSearchRequestSchema,
  StorefrontSearchSuggestionsRequestSchema,
} from '../../src/search.ts';

const strict = { onExcessProperty: 'error' } as const;
const question = { locale: 'cs-CZ', query: 'Drill' };
const retail = { marketId: 'cz', retailProfileId: '80000000-0000-4000-8000-000000000001' };
const decodeListing = Schema.decodeUnknownOption(StorefrontProductSearchRequestSchema, strict);

describe('Storefront Product listing selection', () => {
  it('accepts a Guest question or a complete Retail selection, never a proof, claim or selection alone', () => {
    expect(Object.keys(StorefrontProductSearchRetailSchema.fields)).toStrictEqual(['marketId', 'retailProfileId']);
    for (const body of [
      question,
      { ...question, retail },
      { filters: { brandIds: [retail.retailProfileId] }, locale: 'cs', retail },
    ]) {
      expect(Option.getOrThrow(decodeListing(body))).toStrictEqual(body);
    }
    expect(Option.isNone(decodeListing({ locale: question.locale, retail }))).toBe(true);
    for (const selection of [
      null,
      {},
      { marketId: retail.marketId },
      { retailProfileId: retail.retailProfileId },
      { ...retail, marketId: 'cz ' },
      { ...retail, marketId: 'x'.repeat(301) },
      { ...retail, retailProfileId: 'unknown' },
      { ...retail, discoveryProof: 'caller' },
      { ...retail, subject: { kind: 'RETAIL' } },
      { ...retail, visibility: 'PUBLIC' },
    ]) {
      expect(Option.isNone(decodeListing({ ...question, retail: selection }))).toBe(true);
    }
  });

  it('keeps Full Search and Suggestions anonymous and declares the two listing identities in call order', () => {
    for (const schema of [StorefrontSearchRequestSchema, StorefrontSearchSuggestionsRequestSchema]) {
      expect(Option.isNone(Schema.decodeUnknownOption(schema, strict)({ ...question, retail }))).toBe(true);
    }
    const { endpoints } = readStorefrontEndpoints(SearchChannelApi);
    expect(
      endpoints.filter(({ annotations }) => annotations.audience.actors.includes('retail')).map(({ name }) => name),
    ).toEqual(['list']);
    expect(endpoints.find(({ name }) => name === 'list')?.annotations).toMatchObject({
      audience: { actors: ['guest', 'retail'], channels: ['B2C'] },
      errorCodes: expect.arrayContaining([
        'CUSTOMER_SESSION_REQUIRED',
        'CUSTOMER_SESSION_INVALID',
        'PROFILE_ACCESS_DENIED',
        'CUSTOMER_DATA_UNAVAILABLE',
      ]),
      ownerOperations: [
        'commerce.storefront-registry.api.current-storefront-application',
        'commerce.customer-context.api.issue-storefront-discovery-proof',
        'commerce.search.api.storefront-product-search',
      ],
    });
  });
});
