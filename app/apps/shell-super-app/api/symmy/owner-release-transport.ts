import { ActiveApplicationCompositionUnavailableError } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';

import { ModuleApiDispatchError } from '../../src/module-api/admission.ts';
import { dispatchModuleApiRequest } from '../../src/module-api/transport.ts';
import { releaseBaseUrl, releaseOwnerOf } from '../release-path.ts';
import { SymmyUnavailableProblemSchema, symmyUnavailableProblem } from './contract.ts';
import { failSymmyUnavailable, logSymmyUnavailable } from './unavailable.ts';

const relayOrigin = 'https://symmy-owner-relay.invalid';
const operations: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'symmy-integration',
    new Set([
      'symmy-integration/actions/admit-symmy-job',
      'symmy-integration/actions/admit-symmy-sync',
      'reads/symmy-job-status',
      'reads/symmy-route-context',
    ]),
  ],
  ['inventory', new Set(['reads/source-stock-position-resolution'])],
  [
    'catalog',
    new Set([
      'reads/catalog-category-source',
      'reads/catalog-source-products',
      'reads/catalog-source-product-page',
      'reads/variant-codes',
      'reads/product-import-state',
      'reads/product-units-by-code',
      'reads/variant-gtin-assignments',
    ]),
  ],
  ['commerce-order', new Set(['reads/accepted-orders'])],
  ['price-group-catalog', new Set(['reads/price-group-source-associations', 'reads/price-group-definition'])],
  [
    'pricing',
    new Set([
      'reads/price-group-source-prices',
      'reads/current-prices-by-identity',
      'reads/current-supported-currencies',
    ]),
  ],
  ['commerce-market-catalog', new Set(['reads/current-market-catalog'])],
  [
    'commerce-customer-context',
    new Set([
      'reads/customer-group-definition-source',
      'reads/customer-profile-source',
      'reads/customer-profile-source-page',
      'reads/customer-profile-source-facts',
      'reads/customer-profile-source-parties',
      'reads/customer-profile-ico',
      'reads/organization-customer-profile-ico',
      'reads/saved-address-source-bindings',
    ]),
  ],
  [
    'party-registry',
    new Set([
      'reads/source-profile-export',
      'reads/organization-business-name-export',
      'reads/source-party-search',
      'reads/source-contact-points',
    ]),
  ],
]);

/** Only the issuer's release URL and this finite server-owned operation list reach the native relay. */
export const resolveSymmyOwnerReleaseBase = Effect.fn('SymmyOwnerRelay.resolve')(function* resolve(
  path: string,
  owner: string,
) {
  const url = operations.has(owner) ? releaseBaseUrl(path, owner, relayOrigin) : Option.none<URL>();
  return Option.isSome(url) ? url.value : yield* failSymmyUnavailable('release_unavailable');
});

/**
 * The rejections `forwardSymmyOwnerRelease` raises while it has forwarded nothing: its own closed operation list,
 * the active composition read and release admission. A failure of the owner transport is not one of them.
 */
export const isSymmyReleaseNotForwarded = Schema.is(
  Schema.Union([SymmyUnavailableProblemSchema, ActiveApplicationCompositionUnavailableError, ModuleApiDispatchError]),
);

export const forwardSymmyOwnerRelease = Effect.fn('SymmyOwnerRelay.forward')(function* forward(
  input: RequestInfo | URL,
  init?: RequestInit,
) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const segments = url.pathname.split('/');
  const owner = releaseOwnerOf(segments.slice(0, 5).join('/'));
  if (
    url.origin !== relayOrigin ||
    owner === undefined ||
    operations.get(owner)?.has(segments.slice(5).join('/')) !== true ||
    url.search !== '' ||
    request.method !== 'POST'
  ) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  // The active composition or release admission refused it, or the admitted owner could not be reached.
  return yield* dispatchModuleApiRequest(request).pipe(
    Effect.tapError((error) =>
      logSymmyUnavailable(isSymmyReleaseNotForwarded(error) ? 'release_unavailable' : 'dependency_unavailable'),
    ),
  );
});
