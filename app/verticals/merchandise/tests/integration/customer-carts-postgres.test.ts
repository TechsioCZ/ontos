import { randomUUID } from 'node:crypto';
import { SaveCustomerCartsSchema } from '@app/merchandise-storefront-contracts/storefront-order';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { readCustomerCarts, saveCustomerCarts } from '../../src/services/customer-carts.ts';
import { catalogState, withMerchandise } from './support/merchandise-database.ts';

it.live('commits two named carts, isolates accounts and markets, and refuses a stale device', () =>
  withMerchandise(catalogState, ({ db, scope }) =>
    Effect.gen(function* namedCarts() {
      const draft = yield* Schema.decodeUnknownEffect(SaveCustomerCartsSchema)({
        _tag: 'SaveCustomerCarts',
        collection: {
          activeCartId: 'second',
          carts: ['first', 'second'].map((id, index) => ({
            cart: {
              lines: [
                {
                  imageAlt: '',
                  imageSrc: '/a',
                  minimumQuantity: 1,
                  name: 'Šroub',
                  priceMinor: 100,
                  productId: 'p',
                  quantity: index + 1,
                  sku: 'A',
                  slug: 'a',
                  stockCount: 30,
                  unit: 'ks',
                },
              ],
              version: 3,
            },
            id,
            name: id,
          })),
        },
        customerAccountId: 'alice',
        marketId: randomUUID(),
      });
      const save = (revision: number) =>
        db.transaction((transaction) => saveCustomerCarts(transaction, scope, draft, revision));
      expect(yield* save(0)).toStrictEqual({ revision: 1 });
      expect(yield* save(0)).toBeUndefined();
      const fresh = yield* db.transaction((transaction) => readCustomerCarts(transaction, scope, draft));
      expect(fresh.collection).toStrictEqual(draft.collection);
      expect(yield* save(1)).toStrictEqual({ revision: 2 });
      expect(yield* save(1)).toBeUndefined();
      for (const other of [{ customerAccountId: 'bob' }, { marketId: randomUUID() }]) {
        const different = yield* Schema.decodeUnknownEffect(SaveCustomerCartsSchema)({ ...draft, ...other });
        expect((yield* readCustomerCarts(db, scope, different)).collection).toBeUndefined();
      }
    }),
  ),
);
