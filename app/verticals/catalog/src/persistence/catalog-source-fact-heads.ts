import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Option } from 'effect';

import type { CatalogSourceRevision } from '../../shared/domain/catalog-source-correlation.ts';
import { catalogSourceCorrelations, catalogSourceFactHeads } from '../database/schema.ts';

/** The Product or Variant whose fact the source states. The caller holds the lock every writer of that fact takes. */
export interface SourceFactTarget {
  readonly fact: 'LIFECYCLE' | `TEXT:${string}`;
  readonly productId: string;
  /** Names the Variant a VARIANT record is bound to; without it the fact is the Product's. */
  readonly variantId?: string;
}

/** The newest revision of the fact the source wrote or confirmed, and whether it holds what the source states now. */
interface StatedRevision {
  readonly restated: boolean;
  readonly revision: number;
}

export type SourceFactDecision<Failure> =
  /** The fact is as this source left it: write it, then record the revision written. */
  | {
      readonly kind: 'APPLY';
      readonly record: (revision: number) => Effect.Effect<void, Failure>;
    }
  /** The source says nothing new, or something it has corrected since. The fact stays as it is. */
  | { readonly kind: 'UNCHANGED' }
  /** The record is not this caller's, or is bound to another Product or Variant. */
  | { readonly kind: 'UNBOUND' }
  /** Somebody else changed the fact since the source stated it, and the source states another value now. */
  | { readonly kind: 'UNSEEN_CHANGE'; readonly statedRevision: number };

/**
 * Decides what a source's statement about a fact it has not read does. The fact's own revisions name who wrote each of
 * them; the source's head adds what they cannot: the order of its statements, and that it confirmed a value somebody
 * else wrote. A source without a head has stated the fact before heads were kept, so its order is unknown and any
 * statement counts as later.
 */
export const decideSourceFact = Effect.fn('CatalogSourceFactHeads.decide')(function* decideSourceFact<Failure>(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  expected: CatalogSourceRevision,
  target: SourceFactTarget,
  current: {
    /** 0 when the target never held the fact. */
    readonly revision: number;
    /** Whether the fact already holds what the source states now. */
    readonly same: boolean;
    /** The newest revision this principal wrote, or the confirmed one when that is newer; none when it has neither. */
    readonly stated: (
      principalId: string,
      confirmedRevision: number,
    ) => Effect.Effect<Option.Option<StatedRevision>, Failure>;
  },
  unavailable: (cause: unknown) => Failure,
): Effect.fn.Return<SourceFactDecision<Failure>, Failure> {
  const { source } = expected;
  const key = {
    entityKind: target.variantId === undefined ? 'PRODUCT' : 'VARIANT',
    issuerId: source.issuerId,
    recordId: source.recordId,
    recordNamespace: source.recordNamespace,
    routeScope: source.routeScope,
    tenantId: scope.tenantId,
  };
  const [binding] = yield* transaction
    .select({
      actingPrincipalId: catalogSourceCorrelations.actingPrincipalId,
      factRevision: catalogSourceFactHeads.factRevision,
      mappingRevision: catalogSourceCorrelations.mappingRevision,
      productId: catalogSourceCorrelations.productId,
      sourceOrder: catalogSourceFactHeads.sourceOrder,
      variantId: catalogSourceCorrelations.variantId,
    })
    .from(catalogSourceCorrelations)
    .leftJoin(
      catalogSourceFactHeads,
      and(
        eq(catalogSourceFactHeads.tenantId, catalogSourceCorrelations.tenantId),
        eq(catalogSourceFactHeads.issuerId, catalogSourceCorrelations.issuerId),
        eq(catalogSourceFactHeads.routeScope, catalogSourceCorrelations.routeScope),
        eq(catalogSourceFactHeads.recordNamespace, catalogSourceCorrelations.recordNamespace),
        eq(catalogSourceFactHeads.entityKind, catalogSourceCorrelations.entityKind),
        eq(catalogSourceFactHeads.recordId, catalogSourceCorrelations.recordId),
        eq(catalogSourceFactHeads.fact, target.fact),
      ),
    )
    .where(
      and(
        eq(catalogSourceCorrelations.tenantId, key.tenantId),
        eq(catalogSourceCorrelations.issuerId, key.issuerId),
        eq(catalogSourceCorrelations.routeScope, key.routeScope),
        eq(catalogSourceCorrelations.recordNamespace, key.recordNamespace),
        eq(catalogSourceCorrelations.entityKind, key.entityKind),
        eq(catalogSourceCorrelations.recordId, key.recordId),
      ),
    )
    .pipe(Effect.mapError(unavailable));
  if (
    binding === undefined ||
    binding.actingPrincipalId !== scope.principalId ||
    binding.mappingRevision !== source.mappingRevision ||
    binding.productId !== target.productId.toLowerCase() ||
    (target.variantId !== undefined && binding.variantId !== target.variantId.toLowerCase())
  ) {
    return { kind: 'UNBOUND' };
  }
  const order = BigInt(expected.order);
  const record = Effect.fn('CatalogSourceFactHeads.record')(function* record(factRevision: number) {
    const updatedAt = DateTime.toDate(yield* trustedNow.pipe(Effect.orDie));
    yield* transaction
      .insert(catalogSourceFactHeads)
      .values({ ...key, fact: target.fact, factRevision, sourceOrder: order, updatedAt })
      .onConflictDoUpdate({
        set: { factRevision, sourceOrder: order, updatedAt },
        target: [
          catalogSourceFactHeads.tenantId,
          catalogSourceFactHeads.issuerId,
          catalogSourceFactHeads.routeScope,
          catalogSourceFactHeads.recordNamespace,
          catalogSourceFactHeads.entityKind,
          catalogSourceFactHeads.recordId,
          catalogSourceFactHeads.fact,
        ],
      })
      .pipe(Effect.mapError(unavailable));
  });
  if (binding.sourceOrder !== null && order < binding.sourceOrder) {
    return { kind: 'UNCHANGED' };
  }
  if (current.revision === 0) {
    return { kind: 'APPLY', record };
  }
  if (current.same) {
    yield* record(current.revision);
    return { kind: 'UNCHANGED' };
  }
  const stated = Option.getOrUndefined(yield* current.stated(binding.actingPrincipalId, binding.factRevision ?? 0));
  if (stated?.revision === current.revision) {
    return { kind: 'APPLY', record };
  }
  if (stated?.restated === true) {
    yield* record(stated.revision);
    return { kind: 'UNCHANGED' };
  }
  return { kind: 'UNSEEN_CHANGE', statedRevision: stated?.revision ?? 0 };
});
