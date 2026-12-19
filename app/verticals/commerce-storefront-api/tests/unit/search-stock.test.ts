import {
  StorefrontProductSearchRequestSchema,
  StorefrontSearchRequestSchema,
} from '@app/commerce-storefront-api-contracts/search';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { productSearchQuestion, searchQuestion } from '../../api/ingress/search-ingress.ts';

const tenantId = '50000000-0000-4000-8000-000000000001';
const brandId = '10000000-0000-4000-8000-000000000003';
const marketId = '6a9b9f1e-8e3d-4f3c-8d2e-0c1d2e3f4a5b';

describe('The stock question as Search reads it (#1687, #1767)', () => {
  it('asks Search to answer the current stock roster of a listing question that names a Market', () => {
    const payload = Schema.decodeUnknownSync(StorefrontProductSearchRequestSchema)({
      locale: 'cs-CZ',
      query: 'drill',
      stock: { marketId },
    });
    expect(productSearchQuestion(payload, tenantId)).toStrictEqual({
      languageTag: 'cs-CZ',
      query: 'drill',
      stock: 'current',
    });
  });

  it('maps the stock filter as a filter for the edge and never sends it to Search', () => {
    const payload = Schema.decodeUnknownSync(StorefrontProductSearchRequestSchema)({
      filters: { brandIds: [brandId], stock: { inStock: true } },
      locale: 'cs-CZ',
      query: 'drill',
      stock: { marketId },
    });
    const question = productSearchQuestion(payload, tenantId);
    expect(question.filters).toStrictEqual({
      brands: [
        {
          moduleId: 'commerce.catalog',
          resourceId: brandId,
          resourceType: 'commerce.catalog.brand',
          tenantId,
        },
      ],
    });
  });

  it('does not ask Search for stock when the question names no stock', () => {
    const payload = Schema.decodeUnknownSync(StorefrontProductSearchRequestSchema)({
      locale: 'cs-CZ',
      query: 'drill',
    });
    const question = productSearchQuestion(payload, tenantId);
    expect(question).toStrictEqual({ languageTag: 'cs-CZ', query: 'drill' });
    expect(Object.hasOwn(question, 'stock')).toBe(false);
  });

  it('asks Search to answer the current stock roster of a Full Search question in its Market', () => {
    const payload = Schema.decodeUnknownSync(StorefrontSearchRequestSchema)({
      filters: { stock: { minimum: '2' } },
      locale: 'cs-CZ',
      query: 'drill',
      stock: { marketId },
    });
    expect(searchQuestion(payload)).toStrictEqual({
      languageTag: 'cs-CZ',
      query: 'drill',
      stock: 'current',
    });
  });
});
