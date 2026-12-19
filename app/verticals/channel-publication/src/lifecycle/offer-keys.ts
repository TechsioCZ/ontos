import { and, eq, inArray } from 'drizzle-orm';
import { Array as Arr, Effect } from 'effect';

import { publicationItems, recipientOfferKeys } from '../database/schema.ts';
import type { BuiltOutcome } from '../ports/output-builder.ts';
import { withLifecyclePersistenceFailure } from './persistence-failure.ts';
import type { LifecycleTransaction } from './transaction.ts';

/*
 * What a staged feed candidate holds at the recipient (#1729, #1732): one item record per listed offer and the external
 * id it is paired by. Later builds read these rows, so an id another target holds and an offer whose identity changed
 * are found. A key is held until an operator attests the release of the registration; staging never releases one.
 */

/** How many offers one statement reads or writes. */
const OFFERS_PER_STATEMENT = 500;

type OfferKeys = NonNullable<BuiltOutcome['offerKeys']>;

/** Records the items of one batch and answers the key rows still to be written, or that one is held for another item. */
const keysOfBatch = Effect.fn('OfferKeys.batch')(function* keysOfBatch(
  transaction: LifecycleTransaction,
  targetId: string,
  namespace: string,
  offers: OfferKeys['offers'],
) {
  const { tenantId } = transaction.scope;
  yield* transaction
    .insert(publicationItems)
    .values(offers.map(({ identityKey }) => ({ identityKey, kind: 'OFFER', targetId, tenantId })))
    .onConflictDoNothing()
    .pipe(withLifecyclePersistenceFailure);
  const items = yield* transaction
    .select({ id: publicationItems.id, identityKey: publicationItems.identityKey })
    .from(publicationItems)
    .where(
      and(
        eq(publicationItems.tenantId, tenantId),
        eq(publicationItems.targetId, targetId),
        inArray(
          publicationItems.identityKey,
          offers.map(({ identityKey }) => identityKey),
        ),
      ),
    )
    .pipe(withLifecyclePersistenceFailure);
  const itemIds = new Map(items.map(({ id, identityKey }) => [identityKey, id]));
  // One connection serves the transaction, so the reads run one after the other.
  const { held, holding } = yield* Effect.all(
    {
      held: transaction
        .select({
          externalId: recipientOfferKeys.externalId,
          itemId: recipientOfferKeys.itemId,
          namespace: recipientOfferKeys.namespace,
        })
        .from(recipientOfferKeys)
        .where(
          and(
            eq(recipientOfferKeys.tenantId, tenantId),
            eq(recipientOfferKeys.state, 'HELD'),
            inArray(
              recipientOfferKeys.externalId,
              offers.map(({ externalId }) => externalId),
            ),
          ),
        )
        .pipe(withLifecyclePersistenceFailure),
      // An item that holds a key, in whatever namespace, keeps it: a changed registration releases it first.
      holding: transaction
        .select({ itemId: recipientOfferKeys.itemId })
        .from(recipientOfferKeys)
        .where(
          and(
            eq(recipientOfferKeys.tenantId, tenantId),
            eq(recipientOfferKeys.state, 'HELD'),
            inArray(recipientOfferKeys.itemId, [...itemIds.values()]),
          ),
        )
        .pipe(withLifecyclePersistenceFailure),
    },
    { concurrency: 1 },
  );
  const holdingItems: ReadonlySet<string> = new Set(holding.map(({ itemId }) => itemId));
  const takenBy = new Map(
    held.flatMap((row) => (row.namespace === namespace ? [[row.externalId, row.itemId] as const] : [])),
  );
  const collides = offers.some(({ externalId, identityKey }) => {
    const holder = takenBy.get(externalId);
    return holder !== undefined && holder !== itemIds.get(identityKey);
  });
  const rows = offers.flatMap(({ externalId, identityKey }) => {
    const itemId = itemIds.get(identityKey);
    return itemId === undefined || holdingItems.has(itemId)
      ? []
      : [{ externalId, itemId, namespace, targetId, tenantId }];
  });
  return { collides, rows };
});

/**
 * Holds the keys of a candidate for its target, inside the transaction that stages it. Answers whether a key is held
 * for another offer or another target in the namespace, in which case the candidate must not be kept.
 */
export const holdOfferKeys = Effect.fn('OfferKeys.hold')(function* holdOfferKeys(
  transaction: LifecycleTransaction,
  targetId: string,
  { namespace, offers }: OfferKeys,
) {
  const batches = yield* Effect.forEach(
    Arr.chunksOf(offers, OFFERS_PER_STATEMENT),
    (batch) => keysOfBatch(transaction, targetId, namespace, batch),
    { concurrency: 1 },
  );
  // No key is written unless every one is free.
  if (batches.some(({ collides }) => collides)) {
    return true;
  }
  yield* Effect.forEach(
    batches.filter(({ rows }) => rows.length > 0),
    ({ rows }) => transaction.insert(recipientOfferKeys).values(rows).pipe(withLifecyclePersistenceFailure),
    { concurrency: 1, discard: true },
  );
  return false;
});
