import { withD24Page } from '@app/storefront-foundation/d24';
import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import type { StorefrontMarketContext } from '@app/storefront-url-contracts';
import { Context, Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { homepageReads } from '../../src/bff/homepage-reads.ts';
import { storefrontWorld } from '../support/world.ts';

const pathsOf = (world: ReturnType<typeof storefrontWorld>) =>
  world.network.seen.map((seen) => seen.url.pathname.split('/').at(-1));

/** The reads of the homepage of the reference deployment, with the Market the request was already resolved for, if any. */
const readHomepage = (world: ReturnType<typeof storefrontWorld>, market?: StorefrontMarketContext) =>
  Effect.gen(function* read() {
    const services = yield* Layer.build(world.layer);
    const { profile } = Context.get(services, StorefrontDeployment);
    const [approved] = profile.approvedHosts;
    const [served] = profile.languages;
    const context = {
      application: profile.application,
      channel: profile.d24.channel,
      host: approved?.host ?? '',
      language: served?.language ?? '',
    };
    return yield* homepageReads(profile)({ context: market === undefined ? context : { ...context, market } }).pipe(
      withD24Page(6, 'test-page'),
      Effect.provideContext(services),
    );
  });

// review N4: a page that is handed the Market its address resolution read does not ask the owner for it again
it.effect('reads the Content of the page in the Market it was handed, without asking the owner for the Market', () =>
  Effect.gen(function* handed() {
    const asking = storefrontWorld();
    const own = yield* readHomepage(asking);
    expect(pathsOf(asking)).toEqual(['token', 'context', 'token', 'about-us']);
    const given = storefrontWorld();
    const view = yield* readHomepage(given, own.market);
    expect(view.market).toEqual(own.market);
    expect(pathsOf(given)).toEqual(['token', 'about-us']);
  }),
);
