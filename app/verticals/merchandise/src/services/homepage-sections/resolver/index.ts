// The homepage section resolver (#2466): one set of rules for the storefront and the staff preview.
import type { TransactionCapability } from '@app/core-runtime/sdk';
import type { HomepageSectionContext } from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import type { VariantSalesRanking } from '@app/merchandise-storefront-contracts/homepage-sections/variant-sales-ranking';
import { DateTime, Effect, Match } from 'effect';

import { variantSalesRanking } from '../../variant-sales-ranking.ts';
import type { MerchandiseDb, MerchandiseStoreFailure, StoreScope } from '../../merchandise-store.ts';
import { loadHomepageSections } from '../store/index.ts';
import { merchandiseCatalogue } from './merchandise-catalogue.ts';
import { shopPrices } from './ports.ts';
import type { HomepageSectionResolverPorts, HomepageSectionStore } from './ports.ts';

export { resolveForPreview, resolveForStorefront } from './resolve.ts';

/** The best sold variants one section looks for its candidates in. */
const RANKED_VARIANTS = 1000;

const storedSales = (db: MerchandiseDb, scope: StoreScope): HomepageSectionStore['sales'] => ({
  rank: ({ domain, limit = RANKED_VARIANTS, period }) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        variantSalesRanking(
          db,
          scope,
          {
            limit,
            period: period.kind === 'last-days' ? { _tag: 'LastDays', days: period.days } : { _tag: 'WholeHistory' },
            storefrontAppId: domain,
          },
          now,
        ),
      ),
      Effect.map((answer) =>
        Match.value(answer).pipe(
          Match.withReturnType<VariantSalesRanking>(),
          Match.tag('Ranked', ({ variants }) => ({ ranking: variants, status: 'available' })),
          Match.tag('Unavailable', () => ({ status: 'unavailable' })),
          Match.exhaustive,
        ),
      ),
    ),
});

/** The transaction-scoped service of both reads: this company's rows as one domain and market see them. */
export type OpenHomepageSectionStore = (
  context: HomepageSectionContext,
) => Effect.Effect<HomepageSectionStore, MerchandiseStoreFailure>;

export const homepageSectionStore =
  (db: MerchandiseDb, scope: StoreScope): OpenHomepageSectionStore =>
  (context) =>
    merchandiseCatalogue(db, scope, context).pipe(
      Effect.map((catalogue) => ({
        catalogue,
        sales: storedSales(db, scope),
        sections: { list: loadHomepageSections(db, scope) },
      })),
    );

/** The resolver's ports of one read: its transaction, the shop's prices and the owners that read may ask. */
export const homepageSectionPorts = (
  transaction: TransactionCapability<{ readonly open: OpenHomepageSectionStore }>,
  owners: Pick<HomepageSectionResolverPorts, 'access' | 'stock'>,
): HomepageSectionResolverPorts => ({
  ...owners,
  inStore: (context, read) => transaction(({ open }) => open(context).pipe(Effect.flatMap(read))),
  prices: shopPrices,
});
