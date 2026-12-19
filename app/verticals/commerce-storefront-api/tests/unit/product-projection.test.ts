import { CustomerProductDetailResponseSchema } from '@app/catalog-customer-product-contracts/customer-product-detail';
import { CustomerProductSummarySchema } from '@app/catalog-customer-product-contracts/customer-product-page';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { projectProductDetail, projectProductList } from '../../api/ingress/product-projection.ts';

const shown = '0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a11';
const untranslated = '1c7a6b63-ae1f-4b64-8c8f-4a7a1a4dab22';
const variantId = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd44';
const unitId = '4f0d9e96-db4c-4e97-9fbc-7d0d4d7ade55';

const items = Schema.decodeUnknownSync(Schema.Array(CustomerProductSummarySchema))([
  { locale: 'cs-CZ', name: 'Židle', productId: shown, translationStatus: 'PRESENT' },
  { locale: 'cs-CZ', productId: untranslated, translationStatus: 'MISSING_TRANSLATION' },
]);
const missingTranslation = [storefrontNotice('PRODUCT_TRANSLATION_MISSING')];

describe('Anonymous Product projection', () => {
  it('lists the disclosable Products and states a missing translation as a notice', () => {
    expect(projectProductList(items)).toStrictEqual({
      channel: 'B2C',
      items: [
        { locale: 'cs-CZ', name: 'Židle', notices: [], productId: shown },
        { locale: 'cs-CZ', notices: missingTranslation, productId: untranslated },
      ],
      listing: 'NOT_EXHAUSTIVE',
      visibilityContext: 'PUBLIC',
    });
  });

  it('adds the cursor it is given to a page that carries the same marker', () => {
    expect(projectProductList(items.slice(0, 1), 'sealed')).toStrictEqual({
      channel: 'B2C',
      items: [{ locale: 'cs-CZ', name: 'Židle', notices: [], productId: shown }],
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
      variants: [{ name: 'Dub', unitId, unitLabel: 'ks', variantId }, { variantId: untranslated }],
    });
    expect(projectProductDetail(view)).toStrictEqual({
      channel: 'B2C',
      description: 'Dubová židle',
      locale: 'cs-CZ',
      name: 'Židle',
      notices: [],
      productId: shown,
      provenance: {
        product: 'commerce.catalog.api.customer-product-detail',
        visibility: 'commerce.assortment.api.storefront-product-visibility',
      },
      variants: [{ name: 'Dub', unitId, unitLabel: 'ks', variantId }, { variantId: untranslated }],
      visibilityContext: 'PUBLIC',
    });
  });

  it("lists a Variant's whole packs by their own ids, without the content revision the owners are asked with", () => {
    const packageDefinitionId = '5c2a1d0e-7f64-4a0b-8d3c-2b9f1e6a7c45';
    const listedVariantId = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd44';
    const view = Schema.decodeUnknownSync(CustomerProductDetailResponseSchema)({
      locale: 'cs-CZ',
      name: 'Židle',
      productId: shown,
      translationStatus: 'PRESENT',
      variants: [
        {
          packageOptions: [
            {
              contentRevision: 2,
              contentRevisionId: packageDefinitionId,
              packageDefinitionId,
              unitId: listedVariantId,
              unitLabel: 'karton',
            },
          ],
          variantId: listedVariantId,
        },
      ],
    });
    expect(projectProductDetail(view).variants).toStrictEqual([
      {
        packageOptions: [{ packageOptionId: packageDefinitionId, unitId: listedVariantId, unitLabel: 'karton' }],
        variantId: listedVariantId,
      },
    ]);
  });

  it('answers a Product with no recorded Variant as an empty list, not as an outage', () => {
    const view = Schema.decodeUnknownSync(CustomerProductDetailResponseSchema)({
      locale: 'cs-CZ',
      name: 'Židle',
      productId: shown,
      translationStatus: 'PRESENT',
      variants: [],
    });
    expect(projectProductDetail(view)).toStrictEqual({
      channel: 'B2C',
      locale: 'cs-CZ',
      name: 'Židle',
      notices: [],
      productId: shown,
      provenance: {
        product: 'commerce.catalog.api.customer-product-detail',
        visibility: 'commerce.assortment.api.storefront-product-visibility',
      },
      variants: [],
      visibilityContext: 'PUBLIC',
    });
  });
});
