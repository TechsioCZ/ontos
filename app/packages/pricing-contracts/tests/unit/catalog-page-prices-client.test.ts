import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { executeCatalogPagePricesWithAuthorization } from '../../src/api/catalog-page-prices-client.ts';
import { CATALOG_PAGE_PRICES_USE_HEADER, CatalogPagePricesRequestSchema } from '../../src/apis/catalog-page-prices.ts';

const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId: '11111111-1111-4111-8111-111111111111',
});
const request = Schema.decodeUnknownSync(CatalogPagePricesRequestSchema)({
  channelId: 'B2C',
  currencyCode: 'CZK',
  items: [
    {
      catalogSelection: {
        productRef: catalogRef('commerce.catalog.product', '22222222-2222-4222-8222-222222222222'),
        variantRef: catalogRef('commerce.catalog.variant', '33333333-3333-4333-8333-333333333333'),
      },
      unitBasis: {
        quantity: '1',
        unitRef: catalogRef('commerce.catalog.product-unit', '44444444-4444-4444-8444-444444444444'),
      },
    },
  ],
  marketId: 'cz',
});

it.effect('states the use of the answer beside an unchanged question, and nothing when the caller states none', () =>
  Effect.gen(function* statedUse() {
    const sent: Request[] = [];
    const fetch: typeof globalThis.fetch = (input, init) => {
      sent.push(new Request(input, init));
      return Promise.resolve(
        Response.json({ _tag: 'CATALOG_PAGE_PRICED', effectiveAt: '2026-11-21T09:00:00.000Z', prices: [] }),
      );
    };
    const options = { baseUrl: 'https://owner.example.test/pricing-api' };
    for (const each of [options, { ...options, pricesUse: 'amounts' as const }]) {
      yield* executeCatalogPagePricesWithAuthorization(request, 'Bearer credential', 'correlation', each).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }
    expect(sent.map(({ headers }) => headers.get(CATALOG_PAGE_PRICES_USE_HEADER))).toEqual([null, 'amounts']);
    const bodies = yield* Effect.promise(() => Promise.all(sent.map((each) => each.text())));
    expect(new Set(bodies).size).toBe(1);
  }),
);
