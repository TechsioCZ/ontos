import type { ReadServiceFactory } from '@app/core-runtime';
import { and, eq, sql } from 'drizzle-orm';

import { productVariants, products } from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/**
 * Locks the Product of a Variant. A write that needs both rows locks the Product first, as every write that starts
 * from the Product does, so two writes of one Product wait for each other and never deadlock. A Variant never changes
 * its Product, so the Product it names before the lock is the one it names after it.
 */
export const lockProductOfVariant = (transaction: ScopedTransaction, tenantId: string, variantId: string) =>
  transaction
    .select()
    .from(products)
    .where(
      and(
        eq(products.tenantId, tenantId),
        eq(
          products.productId,
          sql`(select ${productVariants.productId} from ${productVariants} where ${and(
            eq(productVariants.tenantId, tenantId),
            eq(productVariants.variantId, variantId),
          )})`,
        ),
      ),
    )
    .for('update')
    .limit(1);
