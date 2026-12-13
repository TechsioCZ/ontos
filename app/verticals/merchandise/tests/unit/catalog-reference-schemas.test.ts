import { expect, it } from 'effect-rstest';
import { Option, Schema } from 'effect';
import { ApplyUpsertSourceProductCommandSchema } from '../../shared/actions/apply-command.ts';
import {
  CatalogProductIdReferenceSchema,
  CatalogVariantIdReferenceSchema,
  CustomerGroupPriceSchema,
  ProductSchema,
  ProductVariantSchema,
  VariantRecordSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import type { PriceGroupIdReferenceSchema } from '@app/merchandise-storefront-contracts/merchandise-model';

const SourceReferencesSchema = Schema.Struct({
  catalogProductId: ProductSchema.fields.catalogProductId,
  catalogVariantId: ProductSchema.fields.catalogVariantId,
  variant: Schema.Struct({ catalogVariantId: ProductVariantSchema.fields.catalogVariantId }),
  variantRecord: Schema.Struct({ catalogVariantId: VariantRecordSchema.fields.catalogVariantId }),
});

it('retains opaque source identifiers across every product and variant snapshot boundary', () => {
  const wire = {
    catalogProductId: 'catalog-product-1',
    catalogVariantId: 'catalog-variant-1',
    variant: { catalogVariantId: 'catalog-variant-2' },
    variantRecord: { catalogVariantId: 'catalog-variant-2' },
  };
  const decoded = Schema.decodeUnknownSync(SourceReferencesSchema)(wire);
  expect(Schema.encodeSync(SourceReferencesSchema)(decoded)).toEqual(wire);
  expect(decoded.catalogProductId).toBe(Schema.decodeUnknownSync(CatalogProductIdReferenceSchema)('catalog-product-1'));
  expect(decoded.catalogVariantId).toBe(Schema.decodeUnknownSync(CatalogVariantIdReferenceSchema)('catalog-variant-1'));
  expect(
    Schema.encodeSync(SourceReferencesSchema)(
      Schema.decodeUnknownSync(SourceReferencesSchema)({
        variant: {},
        variantRecord: {},
      }),
    ),
  ).toEqual({ variant: {}, variantRecord: {} });
});

it('normalizes source writes into the same identifier brands without tightening legacy snapshot reads', () => {
  const command = Schema.decodeUnknownSync(ApplyUpsertSourceProductCommandSchema)({
    _tag: 'UpsertSourceProduct',
    catalogProductId: ' catalog-product-1 ',
    erpCode: 'ERP-1',
    lifecycle: 'ACTIVE',
    name: 'Product',
    sourceRecordId: 'source-1',
    variants: [{ catalogVariantId: ' catalog-variant-1 ', sku: 'ERP-V1' }],
  });
  const productId: typeof CatalogProductIdReferenceSchema.Type = command.catalogProductId;
  const variantIds: readonly (typeof CatalogVariantIdReferenceSchema.Type)[] = command.variants.map(
    (variant) => variant.catalogVariantId,
  );
  expect(productId).toBe('catalog-product-1');
  expect(variantIds).toEqual(['catalog-variant-1']);
});

it('preserves historical customer-group attribution and its existing nonempty 200-character bounds', () => {
  const wire = { catalogVariantId: 'catalog-variant-1', netMinor: 1234, priceGroupId: 'historic-group-1' };
  const decoded = Schema.decodeUnknownSync(CustomerGroupPriceSchema)(wire);
  const groupId: typeof PriceGroupIdReferenceSchema.Type = decoded.priceGroupId;
  expect(groupId).toBe('historic-group-1');
  expect(Schema.encodeSync(CustomerGroupPriceSchema)(decoded)).toEqual(wire);
  for (const field of ['catalogVariantId', 'priceGroupId'] as const) {
    expect(Option.isNone(Schema.decodeUnknownOption(CustomerGroupPriceSchema)({ ...wire, [field]: '' }))).toBe(true);
    expect(
      Option.isNone(Schema.decodeUnknownOption(CustomerGroupPriceSchema)({ ...wire, [field]: 'x'.repeat(201) })),
    ).toBe(true);
  }
});
