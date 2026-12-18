import { Match } from 'effect';

import type { ApplicationRef, SiteArea } from '../domain/context.ts';
import type { Channel } from '../domain/identifiers.ts';
import type { RouteTarget } from '../domain/items.ts';

/*
 * Where an address may stand (#1726, #1728). Both checks are on the owner's canonical text as it arrives: nothing here
 * builds, normalizes or repairs a URL, and an address that fails a check is refused, never rewritten to pass it.
 */

type ContentScope = Extract<RouteTarget, { readonly _tag: 'ContentRoute' }>['scope'];

const pathWithin = (pathname: string, prefix: string): boolean =>
  prefix === '/' || pathname === prefix || pathname.startsWith(`${prefix}/`);

/** The address is https on exactly the approved host and under its path prefix, on a segment boundary (`/shop` is not `/shopping`). */
export const isWithinSiteArea = (address: string, area: SiteArea): boolean => {
  const parsed = URL.parse(address);
  return (
    parsed !== null &&
    parsed.protocol === 'https:' &&
    parsed.hostname === area.host &&
    pathWithin(parsed.pathname, area.pathPrefix)
  );
};

/** Why a public part base cannot be the directory of this site scope's parts; none when it can. */
export const partBaseProblem = (partBase: string, area: SiteArea): string | undefined => {
  const parsed = URL.parse(partBase);
  // `search` is empty for a trailing `?` and `hash` for a trailing `#`, but the canonical text keeps them: look at the text.
  if (parsed === null || parsed.search !== '' || parsed.hash !== '' || /[?#]/u.test(partBase)) {
    return 'the part base is not an absolute address without query or fragment';
  }
  if (!parsed.pathname.endsWith('/')) {
    return 'the part base is not a directory (it does not end with "/")';
  }
  return isWithinSiteArea(partBase, area) ? undefined : 'the part base is outside the approved site scope';
};

/**
 * The protocol's location rule: a part may list exactly the addresses that start with the directory it is served from.
 * `partBase` is that directory as the public part address really is, not where the bytes are stored.
 */
export const isUnderPartBase = (address: string, partBase: string): boolean => address.startsWith(partBase);

/**
 * Why an address cannot be listed by a file served from `partBase`. The one case that is no mistake of the address but
 * the protocol's own rule is the directory itself written without its closing "/": for a path-prefix scope `/shop` the
 * homepage `https://host/shop` is not under `https://host/shop/`, so only a canonical homepage ending with "/" can be
 * listed. D27 never adds the "/": that would be a normalization of an owner's address.
 */
export const outsidePartBaseDetail = (address: string, partBase: string): string =>
  `${address}/` === partBase
    ? `${address} is the directory ${partBase} written without its closing "/", and a file served from a directory cannot list it: the canonical address of the application root has to end with "/" (a D25 statement, never added here)`
    : `${address} is not under the directory its sitemap file is served from (${partBase})`;

/**
 * Whether a Content use written for `scope` is one of this application's in this Channel. Content written for the
 * Tenant is for every Channel; one written for another Channel or Storefront never becomes this page's result.
 */
export const contentScopeApplies = (scope: ContentScope, application: ApplicationRef, channel: Channel): boolean =>
  Match.value(scope).pipe(
    Match.discriminatorsExhaustive('_tag')({
      ChannelContentScope: (own) => own.channel === channel,
      StorefrontContentScope: (own) => own.channel === channel && own.storefrontAppId === application.storefrontAppId,
      TenantContentScope: () => true,
    }),
  );
