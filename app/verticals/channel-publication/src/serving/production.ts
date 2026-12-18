import { Layer } from 'effect';

import { PublicPathProbeHttp } from './public-path-probe.ts';
import { SitemapLocationPortRelay, StorefrontRouteProbeRelay } from './storefront-relay.ts';

/*
 * What a deployment observes over public addresses, as production binds it on the API and the worker host: its own public
 * document and the Storefront Application's sitemap relay. Each one fails closed until the deployment states its address
 * or the application states its relay. No answer is cached and no redirect is followed.
 */

export const PublicObservationsLive = Layer.mergeAll(
  PublicPathProbeHttp,
  SitemapLocationPortRelay,
  StorefrontRouteProbeRelay,
);
