import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { and, asc, eq } from 'drizzle-orm';
import { Effect, Option } from 'effect';
import { Hex } from 'effect/encoding';

import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import { stableCombinationKeyContent } from '../../shared/domain/variant-axes.ts';
import { catalogSourceCorrelations, productVariants, products } from '../database/schema.ts';
import { CatalogSourceRecordsAhead } from './catalog-source-records-ahead.ts';
import { CatalogPersistenceUnavailable } from './errors.ts';
import { variantAxisPersistenceForScope } from './variant-axis-persistence.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/** Stable length-independent encoding of the empty axis vector. */
export const axisFreeCombinationKey = (): string => Hex.encode(sha256(utf8ToBytes('[]')));

const unavailable = (cause: unknown): CatalogPersistenceUnavailable => {
  const failure = new CatalogPersistenceUnavailable({
    code: 'catalog_persistence_unavailable',
    reason: 'Catalog persistence is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

/**
 * The combination identity of a Variant of a Product without Variant axes. A source sells each of its records on its
 * own, so the record the Variant was created from distinguishes it; a Variant no source created has only the empty
 * vector, of which a Product holds one ACTIVE.
 */
export const variantAxisFreeCombinationKey = Effect.fn('VariantCurrentBasis.axisFreeKey')(function* axisFreeKey(
  transaction: ScopedTransaction,
  tenantId: string,
  variantId: string,
) {
  const ahead = (yield* CatalogSourceRecordsAhead).pipe(
    Option.flatMap(({ variantRecord }) => variantRecord(tenantId, variantId)),
  );
  const [source] = Option.isSome(ahead)
    ? [ahead.value]
    : yield* transaction
        .select()
        .from(catalogSourceCorrelations)
        .where(
          and(
            eq(catalogSourceCorrelations.tenantId, tenantId),
            eq(catalogSourceCorrelations.variantId, variantId),
            eq(catalogSourceCorrelations.entityKind, 'VARIANT'),
          ),
        )
        .orderBy(asc(catalogSourceCorrelations.recordedAt), asc(catalogSourceCorrelations.recordId))
        .limit(1)
        .pipe(Effect.mapError(unavailable));
  return source === undefined
    ? axisFreeCombinationKey()
    : Hex.encode(
        sha256(
          utf8ToBytes(
            stableCombinationKeyContent([
              [tenantId, 'source-record', source.issuerId, source.routeScope, source.recordNamespace, source.recordId],
            ]),
          ),
        ),
      );
});

/** Core supplies an already tenant-scoped transaction; all reads share its snapshot. */
export const variantCurrentBasisForScope = (transaction: ScopedTransaction, scope: OperationalScope) => ({
  inspect: Effect.fn('VariantCurrentBasis.inspect')(function* inspect(productRef: ProductRef, variantRef: VariantRef) {
    const { tenantId } = scope;
    if (
      productRef.tenantId !== tenantId ||
      variantRef.tenantId !== tenantId ||
      productRef.moduleId !== 'commerce.catalog' ||
      variantRef.moduleId !== 'commerce.catalog' ||
      productRef.resourceType !== 'commerce.catalog.product' ||
      variantRef.resourceType !== 'commerce.catalog.variant'
    ) {
      return { reason: 'WRONG_SCOPE', status: 'INVALID' } as const;
    }
    const [product] = yield* transaction
      .select({ productId: products.productId })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.productId, productRef.resourceId)))
      .for('share')
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (product === undefined) {
      return { reason: 'MISSING_PRODUCT', status: 'INVALID' } as const;
    }

    const variants = yield* transaction
      .select({
        lifecycleState: productVariants.lifecycleState,
        productId: productVariants.productId,
        variantId: productVariants.variantId,
      })
      .from(productVariants)
      .where(and(eq(productVariants.tenantId, tenantId), eq(productVariants.productId, productRef.resourceId)))
      .for('share')
      .pipe(Effect.mapError(unavailable));
    const candidate = variants.find((row) => row.variantId === variantRef.resourceId);
    if (candidate === undefined || candidate.productId !== productRef.resourceId) {
      return { reason: 'WRONG_PRODUCT', status: 'INVALID' } as const;
    }
    // A recorded draft or retired form remains addressable as history, but cannot
    // be promoted to a new Current selection even when its axis basis is unknown.
    if (candidate.lifecycleState !== 'ACTIVE') {
      return { reason: 'NOT_CURRENT', status: 'INVALID' } as const;
    }

    const axisReader = variantAxisPersistenceForScope(transaction, scope);
    const axisBasis = yield* axisReader
      .readCurrent(productRef)
      .pipe(Effect.catchTag('VariantAxisBasisUnavailable', () => Effect.succeed(null)));
    if (axisBasis === null) {
      return { reason: 'AXIS_BASIS_UNAVAILABLE', status: 'INDETERMINATE' } as const;
    }
    if (axisBasis.axisRevision === 0) {
      return { reason: 'AXIS_REVISION_MISSING', status: 'INDETERMINATE' } as const;
    }
    const recorded = yield* axisReader
      .readRecordedCombinations(productRef, axisBasis)
      .pipe(Effect.catchTag('VariantAxisBasisUnavailable', () => Effect.succeed(null)));
    if (recorded === null) {
      return { reason: 'AXIS_BASIS_UNAVAILABLE', status: 'INDETERMINATE' } as const;
    }
    const own = recorded.find((item) => item.variantId === variantRef.resourceId);
    if (own === undefined) {
      return { reason: 'UNRECORDED_COMBINATION', status: 'INVALID' } as const;
    }
    if (axisBasis.axes.length > 0) {
      const effectiveValues = yield* axisReader
        .readEffectiveValues(productRef, variantRef, axisBasis)
        .pipe(Effect.catchTag('VariantAxisBasisUnavailable', () => Effect.succeed(null)));
      if (effectiveValues === null) {
        return { reason: 'AXIS_BASIS_UNAVAILABLE', status: 'INDETERMINATE' } as const;
      }
      if (effectiveValues.some((value) => value.source === 'MISSING')) {
        return { reason: 'MISSING_AXIS_VALUE', status: 'INVALID' } as const;
      }
      // Source-qualified rows alone do not establish semantic validity, a
      // Product-specific controlled allowed set, or open-selection safety.
      return { axisRevision: axisBasis.axisRevision, reason: 'ALLOWED_SET_UNPROVEN', status: 'INDETERMINATE' } as const;
    }
    // #479 has no owner-issued open-selection proof here. Never promote this candidate.
    return {
      axisRevision: axisBasis.axisRevision,
      combinationKey: own.combinationKey,
      reason: 'OPEN_SELECTION_UNPROVEN',
      status: 'INDETERMINATE',
    } as const;
  }),
});
