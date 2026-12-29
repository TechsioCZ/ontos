import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { decideWithin } from '../../src/bff/storefront-guard.ts';
import { PURCHASE_MEDIA_TYPE, PURCHASE_QUANTITY_HEADER } from '../../src/storefront/purchase-media-type.ts';
import { productWorld, variantId } from '../support/product-page-world.ts';

/** A Product page's Variant asked through the gate, and the quantities the price and availability owners were asked. */
const asked = (headers: Readonly<Record<string, string>>) => {
  const world = productWorld();
  return Effect.flatMap(Layer.build(world.layer), (services) =>
    Effect.provideContext(
      decideWithin(50)({
        headers: new Headers({ host: 'shop.example.test', ...headers }),
        method: 'GET',
        rawPath: world.productPath,
        rawQuery: `variant=${variantId}`,
      }),
      services,
    ),
  ).pipe(
    Effect.map((decision) => ({
      purchase: decision.kind === 'RENDER' ? decision.view.page.product?.purchase : undefined,
      quantities: world
        .reads()
        .filter(({ url }) => url.pathname.endsWith('/price') || url.pathname.endsWith('/availability'))
        .map(({ url }) => url.searchParams.get('quantity')),
    })),
  );
};

it.effect('reads the price and availability of the quantity a purchase ask names', () =>
  Effect.gen(function* chosen() {
    const { purchase, quantities } = yield* asked({
      accept: PURCHASE_MEDIA_TYPE,
      [PURCHASE_QUANTITY_HEADER]: '3',
    });
    expect(quantities).toStrictEqual(['3', '3']);
    expect(purchase).toMatchObject({ quantity: '3' });
  }),
);

it.effect('renders the page for one unit, whatever a page request says of a quantity', () =>
  Effect.gen(function* page() {
    const { purchase, quantities } = yield* asked({ accept: 'text/html', [PURCHASE_QUANTITY_HEADER]: '3' });
    expect(quantities).toStrictEqual(['1', '1']);
    expect(purchase).toMatchObject({ quantity: '1' });
  }),
);

it.effect('asks no owner for a quantity that is not an exact positive decimal', () =>
  Effect.gen(function* refused() {
    for (const quantity of ['0', '-1', '1e3', '2,5', '']) {
      const { purchase, quantities } = yield* asked({
        accept: PURCHASE_MEDIA_TYPE,
        [PURCHASE_QUANTITY_HEADER]: quantity,
      });
      expect([quantity, quantities, purchase]).toStrictEqual([quantity, [], undefined]);
    }
  }),
);
