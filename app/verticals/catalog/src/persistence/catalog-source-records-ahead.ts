import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import { and, asc, eq, inArray, or } from 'drizzle-orm';
import { Context, Effect, Option } from 'effect';

import type { CatalogSourceCorrelation } from '../../shared/domain/catalog-source-correlation.ts';
import { catalogSourceCorrelations } from '../database/schema.ts';
import { sourceRecordKey } from './catalog-source-record-lookup.ts';

type SourceRow = typeof catalogSourceCorrelations.$inferSelect;
/** A Product whose source record a command asks for, and the Variant whose first one it asks for. */
export interface SourceRecordTarget {
  readonly productRef: ProductRef;
  readonly variantRef?: VariantRef;
}

/** The source records one call read together. A record it does not hold was not found here, which proves no absence. */
interface SourceRecordsAhead {
  /** The Product record of exactly this source in the Tenant. */
  readonly productRecord: (tenantId: string, source: CatalogSourceCorrelation) => Option.Option<SourceRow>;
  /** The first Variant record of the Variant in the Tenant, in the order its combination identity takes it. */
  readonly variantRecord: (tenantId: string, variantId: string) => Option.Option<SourceRow>;
}

/** What the items of the running bulk call read together; outside one, every command reads for itself. */
export const CatalogSourceRecordsAhead = Context.Reference<Option.Option<SourceRecordsAhead>>(
  '@app/catalog/persistence/catalog-source-records-ahead/CatalogSourceRecordsAhead',
  { defaultValue: () => Option.none<SourceRecordsAhead>() },
);

/**
 * The source records of the Products one call names, read in one statement. PostgreSQL refuses to change or remove a
 * record, and a call that reads them here creates none, so each serves every item that asks for it.
 */
export const catalogSourceRecordsAheadForScope = (
  transaction: ScopedTransactionExecutor,
  { tenantId }: OperationalScope,
) => {
  const products = new Map<string, SourceRow>();
  const variants = new Map<string, SourceRow>();
  const ahead: SourceRecordsAhead = {
    productRecord: (tenant, source) =>
      Option.fromUndefinedOr(tenant === tenantId ? products.get(sourceRecordKey(source)) : undefined),
    variantRecord: (tenant, variantId) =>
      Option.fromUndefinedOr(tenant === tenantId ? variants.get(variantId.toLowerCase()) : undefined),
  };
  const read = Effect.fn('CatalogSourceRecordsAhead.read')(function* read(targets: readonly SourceRecordTarget[]) {
    const own = targets.filter(({ productRef }) => productRef.tenantId === tenantId);
    if (own.length === 0) {
      return;
    }
    const productIds = [...new Set(own.map(({ productRef }) => productRef.resourceId.toLowerCase()))];
    const variantIds = [
      ...new Set(
        own.flatMap(({ variantRef }) => (variantRef === undefined ? [] : [variantRef.resourceId.toLowerCase()])),
      ),
    ];
    const ofProduct = eq(catalogSourceCorrelations.entityKind, 'PRODUCT');
    const rows = yield* transaction
      .select()
      .from(catalogSourceCorrelations)
      .where(
        and(
          eq(catalogSourceCorrelations.tenantId, tenantId),
          inArray(catalogSourceCorrelations.productId, productIds),
          variantIds.length === 0
            ? ofProduct
            : or(
                ofProduct,
                and(
                  eq(catalogSourceCorrelations.entityKind, 'VARIANT'),
                  inArray(catalogSourceCorrelations.variantId, variantIds),
                ),
              ),
        ),
      )
      .orderBy(asc(catalogSourceCorrelations.recordedAt), asc(catalogSourceCorrelations.recordId));
    for (const row of rows) {
      if (row.entityKind === 'PRODUCT') {
        products.set(sourceRecordKey(row), row);
      } else if (!variants.has(row.variantId)) {
        variants.set(row.variantId, row);
      }
    }
  });
  /** One statement for what each target would ask alone: the record of its Product, and that of its Variant. */
  const readAhead = (targets: readonly SourceRecordTarget[]) => ({
    read: read(targets),
    reads: 1,
    replaces: targets.reduce((asked, { variantRef }) => asked + (variantRef === undefined ? 1 : 2), 0),
  });
  /** Runs the items of the call on the records the read found. */
  const within = <Value, Failure, Requirements>(items: Effect.Effect<Value, Failure, Requirements>) =>
    items.pipe(Effect.updateService(CatalogSourceRecordsAhead, () => Option.some(ahead)));
  return { readAhead, within };
};
export type CatalogSourceRecordsReader = ReturnType<typeof catalogSourceRecordsAheadForScope>;
