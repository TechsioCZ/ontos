import { CartSnapshotSchema } from '@app/merchandise-storefront-contracts/storefront-order';
import type { CartLookupSchema, SaveCustomerCartsSchema } from '@app/merchandise-storefront-contracts/storefront-order';
import { and, eq } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { customerCarts } from '../database/schema.ts';
import { query, whereScope } from './merchandise-store.ts';
import type { MerchandiseDb, StoreScope } from './merchandise-store.ts';

type Lookup = typeof CartLookupSchema.Type;
const ownCarts = (scope: StoreScope, lookup: Lookup) =>
  and(
    whereScope(customerCarts, scope),
    eq(customerCarts.marketId, lookup.marketId),
    eq(customerCarts.customerAccountId, lookup.customerAccountId),
  );

export const readCustomerCarts = Effect.fn('Merchandise.readCustomerCarts')(function* readCustomerCarts(
  db: MerchandiseDb,
  scope: StoreScope,
  lookup: Lookup,
) {
  const [row] = yield* query(db.select().from(customerCarts).where(ownCarts(scope, lookup)));
  return yield* query(
    Schema.decodeUnknownEffect(CartSnapshotSchema)(
      row ?? { customerAccountId: lookup.customerAccountId, marketId: lookup.marketId, revision: 0 },
    ),
  );
});

/** Compare-and-set the whole collection: moving between drafts is atomic, even for simultaneous first saves. */
export const saveCustomerCarts = Effect.fn('Merchandise.saveCustomerCarts')(function* saveCustomerCarts(
  db: MerchandiseDb,
  scope: StoreScope,
  command: typeof SaveCustomerCartsSchema.Type,
  expected: number,
) {
  const { collection, customerAccountId, marketId } = command;
  const next = { collection, revision: expected + 1 };
  const returning = { revision: customerCarts.revision };
  const [saved] =
    expected === 0
      ? yield* query(
          db
            .insert(customerCarts)
            .values({ ...scope, customerAccountId, marketId, ...next })
            .onConflictDoNothing()
            .returning(returning),
        )
      : yield* query(
          db
            .update(customerCarts)
            .set(next)
            .where(and(ownCarts(scope, command), eq(customerCarts.revision, expected)))
            .returning(returning),
        );
  return saved;
});
