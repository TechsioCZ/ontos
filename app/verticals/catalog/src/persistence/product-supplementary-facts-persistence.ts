import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';

import type { SetProductSupplementaryFactsPayload } from '../../shared/actions/set-product-supplementary-facts.ts';
import { productSupplementaryFactRevisions, productSupplementaryFacts, products } from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
interface Change {
  readonly actionInvocationId: string;
  readonly payload: SetProductSupplementaryFactsPayload;
  readonly principalId: string;
}
export type ProductSupplementaryFactsOutcome =
  | { readonly changed: boolean; readonly kind: 'STORED'; readonly revision: number }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly actualRevision: number; readonly kind: 'STALE' };

export class ProductSupplementaryFactsPersistenceUnavailable extends Schema.TaggedError<ProductSupplementaryFactsPersistenceUnavailable>()(
  'ProductSupplementaryFactsPersistenceUnavailable',
  { code: Schema.Literal('product_supplementary_facts_unavailable'), reason: Schema.String },
) {}

const unavailable = (cause?: unknown) => {
  const failure = new ProductSupplementaryFactsPersistenceUnavailable({
    code: 'product_supplementary_facts_unavailable',
    reason: 'Supplementary Product facts are temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

type Facts = Readonly<{
  internalDescription: string | null;
  taxCategory: string | null;
  volumeUnit: string | null;
  warrantyMonths: number | null;
}>;

/** A Product with no stored facts holds no value of any of them. */
const sameFacts = (current: Facts | undefined, values: Facts) =>
  (current?.internalDescription ?? null) === values.internalDescription &&
  (current?.taxCategory ?? null) === values.taxCategory &&
  (current?.volumeUnit ?? null) === values.volumeUnit &&
  (current?.warrantyMonths ?? null) === values.warrantyMonths;

/** Core installs tenant scope before constructing this transaction-bound owner service. */
export const productSupplementaryFactsPersistenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
) => {
  const { tenantId } = scope;
  const change = Effect.fn('ProductSupplementaryFacts.change')(function* change({
    actionInvocationId,
    payload,
    principalId,
  }: Change): Effect.fn.Return<ProductSupplementaryFactsOutcome, ProductSupplementaryFactsPersistenceUnavailable> {
    const { productRef } = payload;
    if (productRef.tenantId !== tenantId) {
      return { kind: 'NOT_FOUND' };
    }
    const productId = productRef.resourceId;
    const [owner] = yield* transaction
      .select({ productId: products.productId })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.productId, productId)))
      .for('update')
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (owner === undefined) {
      return { kind: 'NOT_FOUND' };
    }
    const [current] = yield* transaction
      .select()
      .from(productSupplementaryFacts)
      .where(and(eq(productSupplementaryFacts.tenantId, tenantId), eq(productSupplementaryFacts.productId, productId)))
      .for('update')
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    const values = {
      internalDescription: payload.internalDescription ?? null,
      taxCategory: payload.taxCategory ?? null,
      volumeUnit: payload.volumeUnit ?? null,
      warrantyMonths: payload.warrantyMonths ?? null,
    };
    const actualRevision = current?.currentRevision ?? 0;
    // Identical values write nothing, so a rerun with an older revision is still an honest "unchanged".
    if (sameFacts(current, values)) {
      return { changed: false, kind: 'STORED', revision: actualRevision };
    }
    if (actualRevision !== payload.expectedRevision) {
      return { actualRevision, kind: 'STALE' };
    }
    const revision = actualRevision + 1;
    if (current === undefined) {
      yield* transaction
        .insert(productSupplementaryFacts)
        .values({ currentRevision: revision, productId, tenantId, ...values })
        .pipe(Effect.mapError(unavailable));
    } else {
      const updatedAt = DateTime.toDate(yield* trustedNow.pipe(Effect.orDie));
      yield* transaction
        .update(productSupplementaryFacts)
        .set({ currentRevision: revision, updatedAt, ...values })
        .where(
          and(eq(productSupplementaryFacts.tenantId, tenantId), eq(productSupplementaryFacts.productId, productId)),
        )
        .pipe(Effect.mapError(unavailable));
    }
    yield* transaction
      .insert(productSupplementaryFactRevisions)
      .values({
        actingPrincipalId: principalId,
        actionInvocationId,
        evidenceRefs: [...payload.evidenceRefs],
        productId,
        reason: payload.reason,
        revision,
        tenantId,
        ...values,
      })
      .pipe(Effect.mapError(unavailable));
    return { changed: true, kind: 'STORED', revision };
  });
  return { change };
};
