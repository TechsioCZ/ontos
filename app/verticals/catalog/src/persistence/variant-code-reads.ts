import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import { ProductUnitsByCodeResponseSchema } from '../../shared/apis/product-units-by-code.ts';
import { VariantCodesResponseSchema } from '../../shared/apis/variant-codes.ts';
import { VariantGtinAssignmentsResponseSchema } from '../../shared/apis/variant-gtin-assignments.ts';
import {
  catalogSourceCorrelations,
  commercialGtinAssignmentRevisions,
  commercialGtinAssignments,
  commercialSkuReservations,
  productLocalizedFacts,
  products,
  productUnits,
  productVariants,
} from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

export class CatalogCodeReadUnavailable extends Schema.TaggedError<CatalogCodeReadUnavailable>()(
  'CatalogCodeReadUnavailable',
  { code: Schema.Literal('catalog_code_read_unavailable'), reason: Schema.String },
) {}

const catalogModule = 'commerce.catalog';
const unavailable = (cause?: unknown) => {
  const failure = new CatalogCodeReadUnavailable({
    code: 'catalog_code_read_unavailable',
    reason: 'Catalog codes are temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

/** Private owner service: the batch code lookups a source integration needs. */
export const catalogCodeReadsForScope = (transaction: ScopedTransaction, scope: OperationalScope) => {
  const { tenantId } = scope;
  const variantRef = (variantId: string) => ({
    moduleId: catalogModule,
    resourceId: variantId,
    resourceType: 'commerce.catalog.variant',
    tenantId,
  });
  const ownVariantIds = (refs: readonly VariantRef[]) => [
    ...new Set(refs.flatMap((ref) => (ref.tenantId === tenantId ? [ref.resourceId] : []))),
  ];
  const unitsByCode = Effect.fn('CatalogCodeReads.unitsByCode')(function* unitsByCode(codes: readonly string[]) {
    const rows = yield* transaction
      .select()
      .from(productUnits)
      .where(and(eq(productUnits.tenantId, tenantId), inArray(productUnits.code, [...codes])))
      .orderBy(asc(productUnits.code))
      .pipe(Effect.mapError(unavailable));
    return yield* Schema.decodeUnknownEffect(ProductUnitsByCodeResponseSchema)({
      units: rows.map((row) => ({
        code: row.code,
        label: row.label,
        lifecycle: row.lifecycleState,
        ruleRevision: row.currentRuleRevision,
        unitRef: {
          moduleId: catalogModule,
          resourceId: row.unitId,
          resourceType: 'commerce.catalog.product-unit',
          tenantId,
        },
      })),
    }).pipe(Effect.mapError(unavailable));
  });
  const gtinAssignments = Effect.fn('CatalogCodeReads.gtinAssignments')(function* gtinAssignments(
    refs: readonly VariantRef[],
    codes: readonly string[] = [],
  ) {
    const rows = yield* transaction
      .select({
        attributionEvidenceRef: commercialGtinAssignmentRevisions.attributionEvidenceRef,
        code: commercialGtinAssignments.gtin,
        revision: commercialGtinAssignments.currentRevision,
        state: commercialGtinAssignments.state,
        variantId: commercialGtinAssignments.variantId,
      })
      .from(commercialGtinAssignments)
      .innerJoin(
        commercialGtinAssignmentRevisions,
        and(
          eq(commercialGtinAssignmentRevisions.tenantId, commercialGtinAssignments.tenantId),
          eq(commercialGtinAssignmentRevisions.gtin, commercialGtinAssignments.gtin),
          eq(commercialGtinAssignmentRevisions.revision, commercialGtinAssignments.currentRevision),
        ),
      )
      .where(
        and(
          eq(commercialGtinAssignments.tenantId, tenantId),
          isNull(commercialGtinAssignments.packageDefinitionId),
          or(
            inArray(commercialGtinAssignments.variantId, ownVariantIds(refs)),
            inArray(commercialGtinAssignments.gtin, [...codes]),
          ),
        ),
      )
      .orderBy(asc(commercialGtinAssignments.gtin))
      .pipe(Effect.mapError(unavailable));
    return yield* Schema.decodeUnknownEffect(VariantGtinAssignmentsResponseSchema)({
      assignments: rows.map(({ variantId, ...row }) => ({
        ...row,
        target: { kind: 'VARIANT', tenantId, variantId },
        variantRef: variantRef(variantId),
      })),
    }).pipe(Effect.mapError(unavailable));
  });
  const variantCodes = Effect.fn('CatalogCodeReads.variantCodes')(function* variantCodes(refs: readonly VariantRef[]) {
    const variantIds = ownVariantIds(refs);
    const variants = yield* transaction
      .select({
        name: products.name,
        productId: productVariants.productId,
        variantId: productVariants.variantId,
      })
      .from(productVariants)
      .innerJoin(
        products,
        and(eq(products.tenantId, productVariants.tenantId), eq(products.productId, productVariants.productId)),
      )
      .where(and(eq(productVariants.tenantId, tenantId), inArray(productVariants.variantId, variantIds)))
      .orderBy(asc(productVariants.variantId))
      .pipe(Effect.mapError(unavailable));
    const productIds = [...new Set(variants.map((variant) => variant.productId))];
    const [names, skus, sources] = yield* Effect.all(
      [
        transaction
          .select()
          .from(productLocalizedFacts)
          .where(
            and(eq(productLocalizedFacts.tenantId, tenantId), inArray(productLocalizedFacts.productId, productIds)),
          )
          .orderBy(asc(productLocalizedFacts.locale))
          .pipe(Effect.mapError(unavailable)),
        transaction
          .select()
          .from(commercialSkuReservations)
          .where(
            and(
              eq(commercialSkuReservations.tenantId, tenantId),
              eq(commercialSkuReservations.state, 'CURRENT'),
              isNull(commercialSkuReservations.packageDefinitionId),
              inArray(commercialSkuReservations.variantId, variantIds),
            ),
          )
          .pipe(Effect.mapError(unavailable)),
        transaction
          .select()
          .from(catalogSourceCorrelations)
          .where(
            and(
              eq(catalogSourceCorrelations.tenantId, tenantId),
              eq(catalogSourceCorrelations.entityKind, 'VARIANT'),
              inArray(catalogSourceCorrelations.variantId, variantIds),
            ),
          )
          .pipe(Effect.mapError(unavailable)),
      ],
      { concurrency: 1 },
    );
    return yield* Schema.decodeUnknownEffect(VariantCodesResponseSchema)({
      variants: variants.map((variant) => {
        const sourceIds = new Set(
          sources.flatMap((row) => (row.variantId === variant.variantId ? [row.recordId] : [])),
        );
        const code = {
          localizedNames: names.flatMap((row) =>
            row.productId === variant.productId && row.state === 'SET' && row.name !== null
              ? [{ locale: row.locale, name: row.name }]
              : [],
          ),
          productRef: {
            moduleId: catalogModule,
            resourceId: variant.productId,
            resourceType: 'commerce.catalog.product',
            tenantId,
          },
          variantRef: variantRef(variant.variantId),
        };
        if (variant.name !== null) {
          Object.assign(code, { productName: variant.name });
        }
        const sku = skus.find((row) => row.variantId === variant.variantId);
        if (sku !== undefined) {
          Object.assign(code, { sku: sku.displayCode });
        }
        const [sourceRecordId] = sourceIds;
        if (sourceIds.size === 1) {
          Object.assign(code, { sourceRecordId });
        }
        return code;
      }),
    }).pipe(Effect.mapError(unavailable));
  });
  return { gtinAssignments, unitsByCode, variantCodes };
};
