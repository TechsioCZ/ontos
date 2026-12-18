import {
  CUSTOMER_PRODUCT_AXIS_VALUE_ITEM_MAXIMUM,
  CUSTOMER_PRODUCT_VARIANT_AXIS_MAXIMUM,
  CustomerProductDetailResponseSchema,
} from '@app/catalog-customer-product-contracts/customer-product-detail';
import { CustomerProductSummarySchema } from '@app/catalog-customer-product-contracts/customer-product-page';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import { StorefrontProductsDetailResponseSchema } from '@app/commerce-storefront-api-contracts/products';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { projectProductDetail, projectProductList } from '../../api/ingress/product-projection.ts';

const shown = '0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a11';
const untranslated = '1c7a6b63-ae1f-4b64-8c8f-4a7a1a4dab22';
const variantId = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd44';
const unitId = '4f0d9e96-db4c-4e97-9fbc-7d0d4d7ade55';

const axisIdOf = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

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

  it('passes on the Variant Axes of the listed Variants field by field, with labels only where Catalog gave them', () => {
    const axisId = '5a1eaf07-ec5d-4fa8-a0cd-8e1e5e8bef66';
    const valueId = '6b2fb018-fd6e-4ab9-b1de-9f2f6f9cc077';
    const oak = 'a'.repeat(64);
    const ash = 'b'.repeat(64);
    const view = Schema.decodeUnknownSync(CustomerProductDetailResponseSchema)({
      locale: 'cs-CZ',
      name: 'Židle',
      productId: shown,
      translationStatus: 'PRESENT',
      variantAxes: [
        {
          axisId,
          label: 'Dřevo',
          values: [
            { items: [{ kind: 'CONTROLLED', label: 'Dub', valueId }], key: oak },
            {
              items: [
                { amount: '42.5', kind: 'MEASUREMENT', unit: 'mm' },
                { kind: 'SPECIAL', state: 'NOT_APPLICABLE' },
                { kind: 'TEXT' },
              ],
              key: ash,
            },
          ],
        },
      ],
      variants: [
        { axisValues: [{ axisId, key: oak }], unitId, variantId },
        { axisValues: [{ axisId, key: ash }], variantId: untranslated },
      ],
    });
    const projected = projectProductDetail(view);
    expect(projected.variantAxes).toStrictEqual([
      {
        axisId,
        label: 'Dřevo',
        values: [
          { items: [{ kind: 'controlled', label: 'Dub', valueId }], key: oak },
          {
            items: [
              { amount: '42.5', kind: 'measurement', unit: 'mm' },
              { kind: 'special', state: 'NOT_APPLICABLE' },
              { kind: 'text' },
            ],
            key: ash,
          },
        ],
      },
    ]);
    expect(projected.variants).toStrictEqual([
      { axisValues: [{ axisId, key: oak }], unitId, variantId },
      { axisValues: [{ axisId, key: ash }], variantId: untranslated },
    ]);
    expect(
      Schema.decodeUnknownExit(StorefrontProductsDetailResponseSchema)(projected, { onExcessProperty: 'error' })._tag,
    ).toBe('Success');
  });

  it('refuses, at Catalog and at the edge, an axis value that no listed Variant carries', () => {
    const axisId = '5a1eaf07-ec5d-4fa8-a0cd-8e1e5e8bef66';
    const listed = 'a'.repeat(64);
    const hidden = 'c'.repeat(64);
    const answer = {
      locale: 'cs-CZ',
      name: 'Židle',
      productId: shown,
      translationStatus: 'PRESENT',
      variantAxes: [
        {
          axisId,
          values: [
            { items: [{ kind: 'TEXT' }], key: listed },
            { items: [{ kind: 'TEXT' }], key: hidden },
          ],
        },
      ],
      variants: [{ axisValues: [{ axisId, key: listed }], variantId }],
    };
    // A Catalog answer the owner contract refuses is the owner's data being unavailable, never a narrower answer.
    expect(Schema.decodeUnknownExit(CustomerProductDetailResponseSchema)(answer)._tag).toBe('Failure');
    expect(
      Schema.decodeUnknownExit(StorefrontProductsDetailResponseSchema)({
        ...answer,
        channel: 'B2C',
        notices: [],
        provenance: {
          product: 'commerce.catalog.api.customer-product-detail',
          visibility: 'commerce.assortment.api.storefront-product-visibility',
        },
        variantAxes: [
          {
            axisId,
            values: [
              { items: [{ kind: 'text' }], key: listed },
              { items: [{ kind: 'text' }], key: hidden },
            ],
          },
        ],
        visibilityContext: 'PUBLIC',
      })._tag,
    ).toBe('Failure');
  });

  it('passes on every Catalog answer at its limits of axes and of items per value', () => {
    const key = 'a'.repeat(64);
    const view = Schema.decodeUnknownSync(CustomerProductDetailResponseSchema)({
      locale: 'cs-CZ',
      name: 'Židle',
      productId: shown,
      translationStatus: 'PRESENT',
      variantAxes: Array.from({ length: CUSTOMER_PRODUCT_VARIANT_AXIS_MAXIMUM }, (_, index) => ({
        axisId: axisIdOf(index),
        values: [
          {
            items: Array.from({ length: CUSTOMER_PRODUCT_AXIS_VALUE_ITEM_MAXIMUM }, () => ({ kind: 'TEXT' })),
            key,
          },
        ],
      })),
      variants: [
        {
          axisValues: Array.from({ length: CUSTOMER_PRODUCT_VARIANT_AXIS_MAXIMUM }, (_, index) => ({
            axisId: axisIdOf(index),
            key,
          })),
          variantId,
        },
      ],
    });
    expect(
      Schema.decodeUnknownExit(StorefrontProductsDetailResponseSchema)(projectProductDetail(view), {
        onExcessProperty: 'error',
      })._tag,
    ).toBe('Success');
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
