import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type { FeedContext, SitemapContext } from '../../../src/domain/context.ts';
import { verifyDeclaredContext } from '../../../src/operations/context-verification.ts';
import { expectTagged } from '../../support/tagged.ts';
import { StorefrontContextPort } from '../../../src/ports/storefront-context.ts';
import {
  REPRESENTATIVE,
  feedOf,
  measureBuild,
  measureVerification,
  sitemapOf,
} from '../../support/owner-call-counts.fixture.ts';
import { withStandInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * How often one representative build asks each owner, before and after reads are shared inside the build (#2244): 200
 * Offers of 200 Products, a sitemap of 250 routes in 2 languages (200 Products, 20 Categories, 30 Content pages), and one
 * confirmation of the declared context. The owners are the real adapters over counting doubles of the wire, and of the
 * address owner (D25) and the change dates, which D27 only has as ports. A count over a double is a count of D27's asks,
 * not a measurement of an owner.
 *
 * `bare` is the builders as they were: no scope keeps an answer and nothing is asked ahead. `worker` is `outputBuildersOver`,
 * which the worker runs. One Product in sixteen is not disclosed, so the build keeps some Offers and routes out, and the two
 * must still agree on every one of them.
 */

const FEED_BEFORE = {
  'Address.offerAddress': 188,
  'Assortment.products-asked': 200,
  'Assortment.publication-disclosure.products': 200,
  'Availability.publication-availability': 188,
  'Catalog.catalog-tax-category': 188,
  'Catalog.classify': 188,
  'Catalog.describe': 188,
  'Catalog.list': 4,
  'Catalog.media': 188,
  'Catalog.quantity': 388,
  'Content.published-content': 188,
  'CustomerContext.public-minimum-quantity': 200,
  'Pricing.public-offer-price': 188,
  'Privacy.retention-classification': 1,
  'Registry.storefront-dispatch-time': 188,
  'Tax.public-gross-price': 188,
};
const FEED_AFTER = {
  ...FEED_BEFORE,
  'Assortment.publication-disclosure.products': 4,
  'Catalog.quantity': 200,
};

const SITEMAP_BEFORE = {
  'Address.addressInventory': 5,
  'Address.canonicalAddress': 476,
  'Address.siteScopes': 1,
  'Assortment.products-asked': 400,
  'Assortment.publication-disclosure.category': 40,
  'Assortment.publication-disclosure.products': 400,
  'ChangeDates.lastSignificantChange': 474,
  'Content.published-content': 60,
  'Content.published-content-set': 1,
  'Market.resolve-commerce-market': 440,
  'Privacy.retention-classification': 1,
};
const SITEMAP_AFTER = {
  ...SITEMAP_BEFORE,
  'Assortment.products-asked': 200,
  'Assortment.publication-disclosure.category': 20,
  'Assortment.publication-disclosure.products': 4,
  'Market.resolve-commerce-market': 1,
};

/** What the confirmation asked before: application, Channel and audience, each by its own question. */
const asThree = (context: FeedContext | SitemapContext) =>
  Effect.gen(function* three() {
    const storefront = yield* StorefrontContextPort;
    yield* storefront.confirmApplication(context.application);
    yield* storefront.confirmChannel(context.application, context.channel);
    yield* storefront.confirmAudience(context.application, context.channel);
  });

describe('Owner call counts of one representative build (#2244)', () => {
  it.effect(
    'asks the owners less for a feed and keeps every Offer decision the same',
    () =>
      Effect.gen(function* feed() {
        const before = yield* measureBuild(REPRESENTATIVE, feedOf('cs'), 'bare');
        const after = yield* measureBuild(REPRESENTATIVE, feedOf('cs'), 'worker');
        expect(before.tally.snapshot()).toEqual(FEED_BEFORE);
        expect(after.tally.snapshot()).toEqual(FEED_AFTER);
        expectTagged(before.outcome, 'Built');
        // Every byte, every listed and every kept-out Offer, with the evidence each rests on.
        expect(after.outcome).toEqual(before.outcome);
        expect(after.outcome).toMatchObject({ itemCount: 188 });
      }).pipe(withStandInDatabaseClock),
    120_000,
  );

  it.effect(
    'asks the owners less for a sitemap and keeps every route decision the same',
    () =>
      Effect.gen(function* sitemap() {
        const before = yield* measureBuild(REPRESENTATIVE, sitemapOf(), 'bare');
        const after = yield* measureBuild(REPRESENTATIVE, sitemapOf(), 'worker');
        expect(before.tally.snapshot()).toEqual(SITEMAP_BEFORE);
        expect(after.tally.snapshot()).toEqual(SITEMAP_AFTER);
        expectTagged(before.outcome, 'Built');
        expect(after.outcome).toEqual(before.outcome);
        expect(after.outcome).toMatchObject({ itemCount: 474 });
      }).pipe(withStandInDatabaseClock),
    120_000,
  );

  it.effect(
    'asks the Registry once for one confirmation of a context and again for the next',
    () =>
      Effect.gen(function* confirmation() {
        const before = yield* measureVerification(REPRESENTATIVE, feedOf('cs'), asThree, 1);
        expect(before.of('Registry')).toBe(3);

        for (const context of [feedOf('cs'), sitemapOf()]) {
          const twice = yield* measureVerification(REPRESENTATIVE, context, verifyDeclaredContext);
          // Two confirmations, as a build makes before and after it: the second is of a later moment and asks for itself.
          expect(twice.get('Registry.current-storefront-application')).toBe(2);
        }
      }).pipe(withStandInDatabaseClock),
    120_000,
  );
});
