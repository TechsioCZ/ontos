import {
  CUSTOMER_PRODUCT_AXIS_VALUE_ITEM_MAXIMUM,
  CUSTOMER_PRODUCT_VARIANT_AXIS_MAXIMUM,
  CustomerProductDetailResponseSchema,
} from '@app/catalog-customer-product-contracts/customer-product-detail';
import { CustomerProductSummarySchema } from '@app/catalog-customer-product-contracts/customer-product-page';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import { StorefrontProductsDetailResponseSchema } from '@app/commerce-storefront-api-contracts/products';
import { ConfigProvider, Effect, Exit, Layer, Schema } from 'effect';
import { Mac, SecureRandom } from 'effect/crypto';
import { Base64 } from 'effect/encoding';
import { describe, expect, it } from 'effect-rstest';

import { projectProductDetail, projectProductList } from '../../api/ingress/product-projection.ts';
import { publicVariantAxisValueKey, variantAxisValueKeyring } from '../../api/ingress/variant-axis-key.ts';

const shown = '0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a11';
const untranslated = '1c7a6b63-ae1f-4b64-8c8f-4a7a1a4dab22';
const variantId = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd44';
const unitId = '4f0d9e96-db4c-4e97-9fbc-7d0d4d7ade55';

const axisIdOf = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const tenantId = '50000000-0000-4000-8000-000000000001';
const otherTenantId = '50000000-0000-4000-8000-000000000002';
const axisId = '5a1eaf07-ec5d-4fa8-a0cd-8e1e5e8bef66';
const valueId = '6b2fb018-fd6e-4ab9-b1de-9f2f6f9cc077';
const measurementUnitId = '7c3a0129-0e7f-4bca-82ef-a03a7a0dd188';
const oak = 'a'.repeat(64);
const ash = 'b'.repeat(64);

const keyed = Layer.mergeAll(
  Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({ ONTOS_STOREFRONT_CURSOR_KEY: Base64.encode(new Uint8Array(32).fill(7)) }),
  ),
);

const specialItems = (state: string) => ({ items: [{ kind: 'SPECIAL', state }] });
const itemsAtTheLimit = (state: string) =>
  Array.from({ length: CUSTOMER_PRODUCT_AXIS_VALUE_ITEM_MAXIMUM }, () => ({ kind: 'SPECIAL', state }));

/** Two listed Variants told apart by one axis: a labelled Controlled value against a measurement with a state. */
const axisView = Schema.decodeUnknownSync(CustomerProductDetailResponseSchema)({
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
            { amount: '42.5', kind: 'MEASUREMENT', unitId: measurementUnitId, unitLabel: 'mm' },
            { kind: 'SPECIAL', state: 'NOT_APPLICABLE' },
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

const items = Schema.decodeUnknownSync(Schema.Array(CustomerProductSummarySchema))([
  { locale: 'cs-CZ', name: 'Židle', productId: shown, translationStatus: 'PRESENT' },
  { locale: 'cs-CZ', productId: untranslated, translationStatus: 'MISSING_TRANSLATION' },
]);
const missingTranslation = [storefrontNotice('PRODUCT_TRANSLATION_MISSING')];

/** A Catalog detail whose one axis names these keys, carried by these Variants. */
const answerWith = (keys: readonly string[], carried: readonly string[]) => ({
  locale: 'cs-CZ',
  name: 'Židle',
  productId: shown,
  translationStatus: 'PRESENT',
  variantAxes: [
    { axisId, values: keys.map((key, index) => ({ ...specialItems(index === 0 ? 'NONE' : 'UNKNOWN'), key })) },
  ],
  variants: carried.map((key, index) => ({
    axisValues: [{ axisId, key }],
    variantId: index === 0 ? variantId : untranslated,
  })),
});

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

  it.effect('publishes the Variant identities of a detail and nothing about price or availability', () =>
    Effect.gen(function* plainDetail() {
      const view = Schema.decodeUnknownSync(CustomerProductDetailResponseSchema)({
        description: 'Dubová židle',
        locale: 'cs-CZ',
        name: 'Židle',
        productId: shown,
        translationStatus: 'PRESENT',
        variants: [{ name: 'Dub', unitId, unitLabel: 'ks', variantId }, { variantId: untranslated }],
      });
      // A detail without axes needs no key: the deployment key is not even read.
      expect(yield* projectProductDetail(view, Effect.die('no key is needed'), tenantId)).toStrictEqual({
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
    }).pipe(Effect.provide(keyed)),
  );

  it.effect('passes on the Variant Axes field by field, with public keys and labels only where Catalog gave them', () =>
    Effect.gen(function* axesOfListedVariants() {
      const projected = yield* projectProductDetail(axisView, variantAxisValueKeyring, tenantId);
      const keyring = yield* variantAxisValueKeyring;
      const publicKey = (catalogKey: string) =>
        publicVariantAxisValueKey(keyring, { axisId, catalogKey, productId: shown, tenantId });
      const [oakKey, ashKey] = [yield* publicKey(oak), yield* publicKey(ash)];
      expect(projected.variantAxes).toStrictEqual([
        {
          axisId,
          label: 'Dřevo',
          values: [
            { items: [{ kind: 'controlled', label: 'Dub', valueId }], key: oakKey },
            {
              items: [
                { amount: '42.5', kind: 'measurement', unitId: measurementUnitId, unitLabel: 'mm' },
                { kind: 'special', state: 'NOT_APPLICABLE' },
              ],
              key: ashKey,
            },
          ],
        },
      ]);
      expect(projected.variants).toStrictEqual([
        { axisValues: [{ axisId, key: oakKey }], unitId, variantId },
        { axisValues: [{ axisId, key: ashKey }], variantId: untranslated },
      ]);
      // Catalog's own keys, whose values a guess could be checked against, never leave the edge.
      expect(JSON.stringify(projected)).not.toContain(oak);
      expect(JSON.stringify(projected)).not.toContain(ash);
      expect(
        Exit.isSuccess(
          Schema.decodeUnknownExit(StorefrontProductsDetailResponseSchema)(projected, { onExcessProperty: 'error' }),
        ),
      ).toBe(true);
      // The same answer has the same keys on every request; another Tenant's answer has others.
      expect((yield* projectProductDetail(axisView, variantAxisValueKeyring, tenantId)).variantAxes).toStrictEqual(
        projected.variantAxes,
      );
      const foreign = yield* projectProductDetail(axisView, variantAxisValueKeyring, otherTenantId);
      expect(foreign.variantAxes?.[0]?.values[0]?.key).not.toBe(oakKey);
    }).pipe(Effect.provide(keyed)),
  );

  it('refuses, at Catalog and at the edge, an axis value that no listed Variant carries, and an axis of one value', () => {
    const listed = 'a'.repeat(64);
    const other = 'b'.repeat(64);
    const hidden = 'c'.repeat(64);
    const edge = (catalog: ReturnType<typeof answerWith>) => ({
      ...catalog,
      channel: 'B2C',
      notices: [],
      provenance: {
        product: 'commerce.catalog.api.customer-product-detail',
        visibility: 'commerce.assortment.api.storefront-product-visibility',
      },
      variantAxes: catalog.variantAxes.map((axis) => ({
        ...axis,
        values: axis.values.map((value) => ({
          items: value.items.map(({ state }) => ({ kind: 'special', state })),
          key: value.key,
        })),
      })),
      visibilityContext: 'PUBLIC',
    });
    // A Catalog answer the owner contract refuses is the owner's data being unavailable, never a narrower answer.
    for (const refused of [answerWith([listed, hidden], [listed, listed]), answerWith([listed], [listed, listed])]) {
      expect(Exit.isFailure(Schema.decodeUnknownExit(CustomerProductDetailResponseSchema)(refused))).toBe(true);
      expect(Exit.isFailure(Schema.decodeUnknownExit(StorefrontProductsDetailResponseSchema)(edge(refused)))).toBe(
        true,
      );
    }
    const told = answerWith([listed, other], [listed, other]);
    expect(Exit.isSuccess(Schema.decodeUnknownExit(CustomerProductDetailResponseSchema)(told))).toBe(true);
    expect(Exit.isSuccess(Schema.decodeUnknownExit(StorefrontProductsDetailResponseSchema)(edge(told)))).toBe(true);
  });

  it.effect(
    "lists a Variant's whole packs by their own ids, without the content revision the owners are asked with",
    () =>
      Effect.gen(function* listedPacks() {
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
        expect((yield* projectProductDetail(view, Effect.die('no key is needed'), tenantId)).variants).toStrictEqual([
          {
            packageOptions: [{ packageOptionId: packageDefinitionId, unitId: listedVariantId, unitLabel: 'karton' }],
            variantId: listedVariantId,
          },
        ]);
      }).pipe(Effect.provide(keyed)),
  );

  it.effect('passes on every Catalog answer at its limits of axes and of items per value', () =>
    Effect.gen(function* atTheLimits() {
      const keys = ['a'.repeat(64), 'b'.repeat(64)];
      const axisIds = Array.from({ length: CUSTOMER_PRODUCT_VARIANT_AXIS_MAXIMUM }, (_, index) => axisIdOf(index));
      const view = Schema.decodeUnknownSync(CustomerProductDetailResponseSchema)({
        locale: 'cs-CZ',
        name: 'Židle',
        productId: shown,
        translationStatus: 'PRESENT',
        variantAxes: axisIds.map((id) => ({
          axisId: id,
          values: [
            { items: itemsAtTheLimit('NONE'), key: keys[0] },
            { items: itemsAtTheLimit('UNKNOWN'), key: keys[1] },
          ],
        })),
        variants: [variantId, untranslated].map((id, position) => ({
          axisValues: axisIds.map((axis) => ({ axisId: axis, key: keys[position] })),
          variantId: id,
        })),
      });
      const projected = yield* projectProductDetail(view, variantAxisValueKeyring, tenantId);
      expect(
        Exit.isSuccess(
          Schema.decodeUnknownExit(StorefrontProductsDetailResponseSchema)(projected, { onExcessProperty: 'error' }),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(keyed)),
  );

  it.effect('answers a Product with no recorded Variant as an empty list, not as an outage', () =>
    Effect.gen(function* noVariants() {
      const view = Schema.decodeUnknownSync(CustomerProductDetailResponseSchema)({
        locale: 'cs-CZ',
        name: 'Židle',
        productId: shown,
        translationStatus: 'PRESENT',
        variants: [],
      });
      expect(yield* projectProductDetail(view, Effect.die('no key is needed'), tenantId)).toStrictEqual({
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
    }).pipe(Effect.provide(keyed)),
  );
});
