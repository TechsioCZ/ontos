import { Effect, Layer } from 'effect';
import { Digest } from 'effect/crypto';

import type { FeedConfiguration } from '../../src/feeds/configuration.ts';
import { FeedStatePort } from '../../src/feeds/configuration.ts';
import { FeedStateRefused } from '../../src/feeds/feed-state-refused.ts';
import { AvailabilityPort } from '../../src/ports/availability.ts';
import { CatalogOffersPort } from '../../src/ports/catalog-offers.ts';
import { ContentSelectionPort } from '../../src/ports/content-selection.ts';
import { DisclosurePort } from '../../src/ports/disclosure.ts';
import { DispatchPort } from '../../src/ports/dispatch.ts';
import { MinimumQuantityPort } from '../../src/ports/minimum-quantity.ts';
import { OfferTextPort } from '../../src/ports/offer-text.ts';
import { PublicMediaPort } from '../../src/ports/public-media.ts';
import { PublicPricePort } from '../../src/ports/public-price.ts';
import { SiteScopesPort } from '../../src/ports/site-scopes.ts';
import { StorefrontContextPort } from '../../src/ports/storefront-context.ts';
import { testOwnerPorts } from './owner-ports.fixture.ts';
import { feedWorld, worldCategories } from './feed-world.fixture.ts';
import type { WorldOffer, WorldOptions } from './feed-world.fixture.ts';
import {
  sitemapChangePort,
  sitemapContentReadPort,
  sitemapLocationPort,
  sitemapWorldPorts,
} from './sitemap-world.fixture.ts';
import type { SitemapWorld } from './sitemap-world.fixture.ts';

/*
 * One set of test owners for the composed `OutputBuilders`: the sitemap world answers the address, Content and route
 * disclosure questions and the feed world the Catalog, offer-fact and offer-address questions, so one composition builds
 * a sitemap and every feed. A test-only layer: nothing under `src` imports it.
 */

/** What the sitemap world answers, read once; a world is made of constant layers, so nothing is left running. */
const sitemapPortsOf = (sitemap: SitemapWorld) =>
  Effect.gen(function* readSitemapPorts() {
    return {
      content: yield* ContentSelectionPort,
      disclosure: yield* DisclosurePort,
      siteScopes: yield* SiteScopesPort,
    };
  }).pipe(Effect.provide(sitemapWorldPorts(sitemap)));

/** What the feed world answers, read once. */
const feedPortsOf = (offers: readonly WorldOffer[], inventory: WorldOptions) =>
  Effect.gen(function* readFeedPorts() {
    return {
      availability: yield* AvailabilityPort,
      catalog: yield* CatalogOffersPort,
      disclosure: yield* DisclosurePort,
      dispatch: yield* DispatchPort,
      media: yield* PublicMediaPort,
      minimumQuantity: yield* MinimumQuantityPort,
      price: yield* PublicPricePort,
      siteScopes: yield* SiteScopesPort,
      storefront: yield* StorefrontContextPort,
      text: yield* OfferTextPort,
    };
  }).pipe(Effect.provide(feedWorld(offers, inventory)));

/**
 * Every owner port in one layer, each question answered by the world that owns it: addresses, Content and route
 * disclosure by the sitemap world; the Catalog, the offer facts, the offer address and offer disclosure by the feed world.
 */
const composedOwnerPorts = (sitemap: SitemapWorld, offers: readonly WorldOffer[], inventory: WorldOptions) =>
  Layer.unwrap(
    Effect.all([sitemapPortsOf(sitemap), feedPortsOf(offers, inventory)]).pipe(
      Effect.map(([fromSitemap, fromFeeds]) =>
        Layer.merge(
          testOwnerPorts({
            availability: fromFeeds.availability,
            catalog: fromFeeds.catalog,
            content: fromSitemap.content,
            disclosure: {
              discloseRoute: fromSitemap.disclosure.discloseRoute,
              discloseSelection: fromFeeds.disclosure.discloseSelection,
            },
            dispatch: fromFeeds.dispatch,
            media: fromFeeds.media,
            minimumQuantity: fromFeeds.minimumQuantity,
            price: fromFeeds.price,
            siteScopes: { ...fromSitemap.siteScopes, offerAddress: fromFeeds.siteScopes.offerAddress },
            storefront: fromFeeds.storefront,
            text: fromFeeds.text,
          }),
          sitemapContentReadPort(sitemap),
        ),
      ),
    ),
  );

/** The feed state of several targets, each with its own configuration, found by the target the build is for. */
const feedStateByTarget = (configurations: ReadonlyMap<string, FeedConfiguration>) =>
  Layer.succeed(FeedStatePort, {
    configuration: (targetId) => {
      const found = configurations.get(targetId);
      return found === undefined
        ? Effect.fail(new FeedStateRefused({ cause: 'STATE_UNAVAILABLE', reason: 'no configuration of this target' }))
        : Effect.succeed(found);
    },
    heldOfferKeys: () => Effect.succeed([]),
    heldOfferKeysOutside: () => Effect.succeed([]),
  });

/** Every input the composed builders need, answered by test owners: a sitemap and the feeds of one application. */
export const composedBuilderInputs = (
  sitemap: SitemapWorld,
  offers: readonly WorldOffer[],
  configurations: ReadonlyMap<string, FeedConfiguration>,
  /** How the Catalog answers for its inventory; a whole and established one when not given. */
  inventory: WorldOptions = {},
) =>
  Layer.mergeAll(
    composedOwnerPorts(sitemap, offers, inventory),
    sitemapChangePort(),
    sitemapLocationPort(),
    worldCategories(offers),
    feedStateByTarget(configurations),
    Digest.layerWebCrypto,
  );
