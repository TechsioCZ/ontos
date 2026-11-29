import { CustomerProductDetailResponseSchema } from '@app/catalog-customer-product-contracts/customer-product-detail';
import { CustomerProductPageResponseSchema } from '@app/catalog-customer-product-contracts/customer-product-page';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { projectProductDetail, projectProductList } from '../../api/ingress/product-projection.ts';

const shown = '0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a11';
const untranslated = '1c7a6b63-ae1f-4b64-8c8f-4a7a1a4dab22';
const hidden = '2d8b7c74-bf2a-4c75-9d9a-5b8b2b5ebc33';
const variantId = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd44';

const { items } = Schema.decodeUnknownSync(CustomerProductPageResponseSchema)({
  completeness: 'CANDIDATES_EXHAUSTED',
  items: [
    { locale: 'cs-CZ', name: 'Židle', productId: shown, translationStatus: 'PRESENT' },
    { locale: 'cs-CZ', name: 'Skrytá', productId: hidden, translationStatus: 'PRESENT' },
    { locale: 'cs-CZ', productId: untranslated, translationStatus: 'MISSING_TRANSLATION' },
  ],
});
const missingTranslation = [storefrontNotice('PRODUCT_TRANSLATION_MISSING')];

describe('Anonymous Product projection', () => {
  it('lists only the disclosable Products and states a missing translation as a notice', () => {
    expect(projectProductList(items, new Set([shown, untranslated]))).toStrictEqual({
      channel: 'B2C',
      items: [
        { locale: 'cs-CZ', name: 'Židle', notices: [], productId: shown },
        { locale: 'cs-CZ', notices: missingTranslation, productId: untranslated },
      ],
      listing: 'NOT_EXHAUSTIVE',
      visibilityContext: 'PUBLIC',
    });
  });

  it('answers an empty page the same way, with the same marker and any cursor', () => {
    expect(projectProductList(items, new Set(), 'sealed')).toStrictEqual({
      channel: 'B2C',
      items: [],
      listing: 'NOT_EXHAUSTIVE',
      nextCursor: 'sealed',
      visibilityContext: 'PUBLIC',
    });
  });

  it('publishes the Variant identities of a detail and nothing about price or availability', () => {
    const view = Schema.decodeUnknownSync(CustomerProductDetailResponseSchema)({
      description: 'Dubová židle',
      locale: 'cs-CZ',
      name: 'Židle',
      productId: shown,
      translationStatus: 'PRESENT',
      variants: [{ variantId }],
    });
    expect(projectProductDetail(view)).toStrictEqual({
      channel: 'B2C',
      description: 'Dubová židle',
      locale: 'cs-CZ',
      name: 'Židle',
      notices: [],
      productId: shown,
      variants: [{ variantId }],
      visibilityContext: 'PUBLIC',
    });
  });
});
