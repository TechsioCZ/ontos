import { importSourceCatalogActionErrors } from '@app/merchandise/apis/import-source-catalog-action';
import { DemoCatalogRevisionResponseSchema } from '@app/merchandise/apis/demo-catalog-revision';
import { MediaImageUploadSchema } from '@app/core-runtime/media/image-contract';
import {
  ImportImageUrlSchema,
  NativeNewVariantsSchema,
  NativeProductContentSchema,
  UpdateNativeProductCommandSchema,
} from '@app/merchandise/contracts/import-source-catalog';
import {
  ApplyCommandPayloadSchema,
  ApplyCreateCategoryCommandSchema,
  ChangeProductImagesPayloadSchema,
} from '@app/merchandise/contracts/apply-command';
import { Schema } from 'effect';

import { symmyWriteOptions } from './contract.ts';
import { IgnoredSeoSchema } from './ignored-seo.ts';

export const SymmyDemoCatalogWriteErrors = [...symmyWriteOptions.error, ...importSourceCatalogActionErrors];

export { DemoCatalogRevisionResponseSchema as SymmyDemoCatalogRevisionResponseSchema } from '@app/merchandise/apis/demo-catalog-revision';

const text = (max: number) => Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(max));
const category = ApplyCreateCategoryCommandSchema.fields;
const product = ApplyCommandPayloadSchema.fields.command.fields;
const revision = ApplyCommandPayloadSchema.fields.expectedRevision;

/** URL references are not fetched by Shell. Bytes use the bounded, signature-verified CoreMedia upload path. */
export const SymmyDemoImageUrlSchema = ImportImageUrlSchema;

export const SymmyDemoCategoriesBatchRequestSchema = Schema.Struct({
  categories: Schema.NonEmptyArray(
    Schema.Struct({
      code: text(100),
      /** The category's names in the other shop languages (`en`, `sk`) where the ERP holds them; slugs optional. */
      localized: category.localized,
      name: category.name,
      parentCode: Schema.optionalKey(text(100)),
      published: category.published,
      ...IgnoredSeoSchema.fields,
      slug: category.slug,
    }),
  ),
  expectedRevision: revision,
});
export type SymmyDemoCategoriesBatchRequest = typeof SymmyDemoCategoriesBatchRequestSchema.Type;

export const SymmyDemoProductsBatchRequestSchema = Schema.Struct({
  expectedRevision: revision,
  products: Schema.NonEmptyArray(
    Schema.Struct({
      ...NativeProductContentSchema.fields,
      ...IgnoredSeoSchema.fields,
      active: Schema.Boolean,
      category: product.category,
      categoryCode: Schema.optionalKey(text(100)),
      categoryId: Schema.optionalKey(text(300)),
      images: Schema.optionalKey(Schema.Array(SymmyDemoImageUrlSchema).check(Schema.isMaxLength(20))),
      lowStockThreshold: product.lowStockThreshold,
      name: product.name,
      priceMinor: product.priceMinor,
      sku: product.sku,
      taxClassificationCode: product.taxClassificationCode,
      unit: product.unit,
      variants: Schema.optionalKey(NativeNewVariantsSchema),
    }).check(
      Schema.makeFilter(({ categoryCode, categoryId }) =>
        categoryCode !== undefined && categoryId !== undefined
          ? 'Name a category code or native id, not both'
          : undefined,
      ),
    ),
  ).check(
    Schema.makeFilter((items) => {
      const skus = items.flatMap(({ sku, variants }) => [sku, ...(variants ?? []).map((item) => item.sku)]);
      return (
        new Set(skus.map((sku) => sku.trim().toLowerCase())).size === skus.length ||
        'Supply distinct product and variant SKUs'
      );
    }),
  ),
});
export type SymmyDemoProductsBatchRequest = typeof SymmyDemoProductsBatchRequestSchema.Type;

export { NativeProductLookupSchema as SymmyDemoProductLookupSchema } from '@app/merchandise/apis/demo-catalog-revision';
const update = UpdateNativeProductCommandSchema.fields;
export const SymmyDemoProductUpdatesSchema = Schema.Struct({
  expectedRevision: revision,
  products: Schema.NonEmptyArray(
    Schema.Struct({
      expectedUpdatedAt: update.expectedUpdatedAt,
      patch: Schema.Struct({ ...update.patch.fields, ...IgnoredSeoSchema.fields }).check(
        Schema.makeFilter((patch) => Object.keys(patch).length > 0 || 'Supply a product change'),
      ),
      productId: update.id,
    }),
  ).check(
    Schema.makeFilter(
      (items) =>
        new Set(items.map(({ productId }) => productId)).size === items.length || 'Edit each product only once',
    ),
  ),
});
export type SymmyDemoProductUpdates = typeof SymmyDemoProductUpdatesSchema.Type;

export const SymmyDemoMediaUploadRequestSchema = Schema.Struct({
  expectedRevision: revision,
  image: MediaImageUploadSchema,
  productId: ChangeProductImagesPayloadSchema.fields.command.fields.id,
});
export type SymmyDemoMediaUploadRequest = typeof SymmyDemoMediaUploadRequestSchema.Type;

/** Native owner ids, never engineered Catalog references. The company is always the credential's selected company. */
export const SymmyDemoCatalogBatchResponseSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      entityId: text(300),
      image: Schema.optionalKey(text(500)),
      index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      outcome: Schema.Literal('APPLIED'),
      revision,
      updatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
    }),
  ),
  legalEntityId: DemoCatalogRevisionResponseSchema.fields.legalEntityId,
  ownerModuleId: Schema.Literal('demo.merchandise'),
  revision,
  tenantId: DemoCatalogRevisionResponseSchema.fields.tenantId,
});
